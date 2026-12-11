'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const constants = require('../../netdeck/desktop/real/lan/constants');
const {
  stableStringify,
  manifestHash,
  createSessionKey,
  deriveSessionKey,
  sealFrame,
  openFrameCiphertext,
  writePlainFrame,
  FrameReader
} = require('../../netdeck/desktop/real/lan/framing');
const {
  DeviceIdentity,
  parsePublicInfo,
  signManifest,
  verifyManifest
} = require('../../netdeck/desktop/real/lan/identity');
const { TransferJournal } = require('../../netdeck/desktop/real/lan/transfer/journal');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-lan-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureSocket() {
  return {
    chunks: [],
    once() { return this; },
    removeListener() { return this; },
    write(chunk, callback) {
      this.chunks.push(Buffer.from(chunk));
      if (callback) queueMicrotask(callback);
      return true;
    },
    destroy() { this.destroyed = true; }
  };
}

function splitFrame(frame) {
  const headerLength = frame.readUInt32BE(0);
  const headerEnd = 4 + headerLength;
  return {
    header: JSON.parse(frame.subarray(4, headerEnd).toString('utf8')),
    body: frame.subarray(headerEnd)
  };
}

async function tcpPair(t) {
  let accept;
  const accepted = new Promise(resolve => { accept = resolve; });
  const server = net.createServer(socket => accept(socket));
  server.on('error', () => { });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const client = net.connect(server.address().port, '127.0.0.1');
  client.on('error', () => { });
  await new Promise((resolve, reject) => {
    client.once('connect', resolve);
    client.once('error', reject);
  });
  const serverSocket = await accepted;
  t.after(async () => {
    client.destroy();
    serverSocket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return { client, serverSocket };
}

async function collectFrames(socket) {
  const frames = [];
  for await (const frame of new FrameReader().readFrames(socket)) frames.push(frame);
  return frames;
}

test('constants and canonical hashes match the v2 wire contract', () => {
  assert.equal(constants.APP_NAMESPACE, 'netdeck-lan');
  assert.equal(constants.PROTOCOL_VERSION, 2);
  assert.equal(constants.CAP_TRANSFER_V2, 4);
  assert.equal(constants.CHUNK_SIZE, 256 * 1024);
  assert.equal(constants.MAX_HEADER, 16384);
  assert.equal(constants.MAX_TRANSFER_FILES, 5000);
  assert.equal(constants.MAX_TRANSFER_BYTES, 8 * 1024 ** 3);
  assert.ok(constants.TRANSFER_STATUSES.COMPLETED);
  assert.equal(
    stableStringify({ z: [{ b: 2, a: 1 }], a: true }),
    '{"a":true,"z":[{"a":1,"b":2}]}'
  );
  assert.throws(() => stableStringify({ value: Infinity }), /non-finite/);
  const manifest = { files: [{ id: 'b', size: 2 }, { id: 'a', size: 1 }] };
  assert.equal(
    manifestHash(manifest),
    crypto.createHash('sha256').update(stableStringify(manifest)).digest('hex')
  );
});

test('device identity persists private keys with 0600 and signs canonical messages', t => {
  const dir = tempDir(t);
  const identity = new DeviceIdentity(dir, { config: { deviceId: 'configured-device' } });
  const identityPath = path.join(dir, 'device-identity.json');
  assert.equal(identity.deviceId, 'configured-device');
  assert.equal(fs.statSync(identityPath).mode & 0o777, 0o600);
  assert.match(identity.fingerprint, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);

  const stored = JSON.parse(fs.readFileSync(identityPath, 'utf8'));
  assert.equal(stored.signPrivateJwk.crv, 'Ed25519');
  assert.equal(stored.exchangePrivateJwk.crv, 'X25519');
  assert.ok(stored.signPrivateJwk.d && stored.exchangePrivateJwk.d);
  const info = identity.publicInfo();
  assert.equal(info.signPublicJwk.d, undefined);
  assert.equal(info.exchangePublicJwk.d, undefined);
  assert.deepEqual(parsePublicInfo(JSON.stringify(info)), info);

  const reloaded = new DeviceIdentity(dir);
  assert.equal(reloaded.deviceId, identity.deviceId);
  assert.equal(reloaded.fingerprint, identity.fingerprint);
  assert.deepEqual(reloaded.publicInfo(), identity.publicInfo());

  const message = { b: 2, a: 1 };
  const signature = reloaded.sign(message);
  assert.ok(identity.verify({ a: 1, b: 2 }, signature, identity.signPublicJwk));
  assert.equal(identity.verify({ a: 1, b: 3 }, signature, identity.signPublicJwk), false);
  const manifest = { files: [{ id: 'a', size: 1 }] };
  assert.ok(verifyManifest(manifest, signManifest(identity, manifest), identity.signPublicJwk));

  assert.throws(
    () => parsePublicInfo({ ...info, signPublicJwk: { ...info.signPublicJwk, crv: 'X25519' } }),
    /curve must be Ed25519/
  );
  assert.throws(
    () => parsePublicInfo({ ...info, exchangePublicJwk: { ...info.exchangePublicJwk, kty: 'RSA' } }),
    /kty must be OKP/
  );
  assert.throws(() => parsePublicInfo({ ...info, fingerprint: '00' }), /fingerprint/);
});

test('X25519 identity and ephemeral session key derivations agree', t => {
  const dir = tempDir(t);
  const alice = new DeviceIdentity(path.join(dir, 'alice'));
  const bob = new DeviceIdentity(path.join(dir, 'bob'));
  const context = 'netdeck-lan-session-test';
  assert.deepEqual(
    alice.deriveExchangeKey(bob.exchangePublicJwk, context),
    bob.deriveExchangeKey(alice.exchangePublicJwk, context)
  );
  assert.notDeepEqual(
    alice.deriveExchangeKey(bob.exchangePublicJwk, context),
    alice.deriveExchangeKey(bob.exchangePublicJwk, context + '-other')
  );

  const sender = crypto.generateKeyPairSync('x25519');
  const receiver = crypto.generateKeyPairSync('x25519');
  const senderPublicJwk = sender.publicKey.export({ format: 'jwk' });
  const receiverPublicJwk = receiver.publicKey.export({ format: 'jwk' });
  const senderKey = createSessionKey(sender.privateKey, receiverPublicJwk, context);
  const receiverKey = deriveSessionKey(receiver.privateKey, senderPublicJwk, context);
  assert.equal(senderKey.length, 32);
  assert.deepEqual(senderKey, receiverKey);
});

test('AES-256-GCM frames authenticate AAD and reject ciphertext/header tampering', async () => {
  const key = crypto.randomBytes(32);
  const header = { v: 2, type: 'DATA', transferId: 'transfer', epoch: 7, fileId: 'file', offset: 0 };
  const plaintext = crypto.randomBytes(4096);
  const socket = captureSocket();
  await sealFrame(socket, key, header, plaintext);
  const frame = Buffer.concat(socket.chunks);
  const parts = splitFrame(frame);
  assert.equal(parts.header.length, plaintext.length);
  assert.equal(parts.body.length, 12 + plaintext.length + 16);
  const iv = parts.body.subarray(0, 12);
  const ciphertext = parts.body.subarray(12);
  assert.deepEqual(openFrameCiphertext(key, parts.header, iv, ciphertext), plaintext);

  const altered = Buffer.from(ciphertext);
  altered[0] ^= 1;
  assert.throws(() => openFrameCiphertext(key, parts.header, iv, altered), error => error.code === 'ERR_FRAME_AUTH');
  assert.throws(
    () => openFrameCiphertext(key, { ...parts.header, offset: 1 }, iv, ciphertext),
    error => error.code === 'ERR_FRAME_AUTH'
  );
  assert.throws(() => openFrameCiphertext(crypto.randomBytes(32), parts.header, iv, ciphertext), /authentication/);
  await assert.rejects(sealFrame(captureSocket(), key, { ...header, v: 1 }, plaintext), /version/);
  await assert.rejects(sealFrame(captureSocket(), key, { ...header, offset: NaN }, plaintext), /offset/);

  const openSocket = captureSocket();
  await writePlainFrame(openSocket, { v: 2, type: 'OPEN', nonce: 'hello' });
  const openParts = splitFrame(Buffer.concat(openSocket.chunks));
  assert.equal(openParts.header.length, 0);
  assert.equal(openParts.body.length, 0);
});

test('FrameReader handles coalesced and fragmented TCP frames', async t => {
  const { client, serverSocket } = await tcpPair(t);
  const key = crypto.randomBytes(32);
  const openHeader = { v: 2, type: 'OPEN', nonce: 'n' };
  const dataHeader = { v: 2, type: 'DATA', transferId: 't', epoch: 1, fileId: 'f', offset: 0 };
  const payload = crypto.randomBytes(10000);

  const openCapture = captureSocket();
  const dataCapture = captureSocket();
  await writePlainFrame(openCapture, openHeader);
  await sealFrame(dataCapture, key, dataHeader, payload);
  const wire = Buffer.concat([...openCapture.chunks, ...dataCapture.chunks]);
  const receivedPromise = collectFrames(serverSocket);

  let position = 0;
  for (const size of [1, 3, 17, 2, 4097, 5, 8191]) {
    if (position >= wire.length) break;
    const chunk = wire.subarray(position, Math.min(position + size, wire.length));
    position += chunk.length;
    await new Promise(resolve => client.write(chunk, resolve));
  }
  if (position < wire.length) await new Promise(resolve => client.write(wire.subarray(position), resolve));
  client.end();

  const frames = await receivedPromise;
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0].header, { ...openHeader, length: 0 });
  assert.deepEqual(frames[0].payload, Buffer.alloc(0));
  assert.deepEqual(frames[1].header, { ...dataHeader, length: payload.length });
  const encrypted = frames[1].payload;
  assert.deepEqual(
    openFrameCiphertext(key, frames[1].header, encrypted.subarray(0, 12), encrypted.subarray(12)),
    payload
  );
});

test('FrameReader rejects oversized headers and destroys the socket', async t => {
  const { client, serverSocket } = await tcpPair(t);
  const received = collectFrames(serverSocket);
  const invalid = Buffer.alloc(4);
  invalid.writeUInt32BE(constants.MAX_HEADER + 1, 0);
  client.end(invalid);
  await assert.rejects(received, error => error.code === 'ERR_FRAME_HEADER_LIMIT');
  assert.equal(serverSocket.destroyed, true);
});

test('journal survives restart, enforces monotonic offsets, and ignores a partial tail', async t => {
  const dir = tempDir(t);
  const files = [{ id: 'a', size: 100 }, { id: 'b', size: 50 }];
  const journal = new TransferJournal(dir, files);
  await journal.load();
  const firstWrite = journal.record('a', 10);
  assert.deepEqual(journal.getOffsets(), { a: 10, b: 0 });
  await firstWrite;
  assert.throws(() => journal.record('a', 9), /monotonic/);
  await Promise.all([journal.record('b', 5), journal.record('a', 20)]);
  await journal.flush({ sync: false });
  await journal.sync();
  const snapshot = await journal.snapshot();
  assert.deepEqual(snapshot.offsets, { a: 20, b: 5 });
  assert.equal(fs.statSync(path.join(dir, 'snapshot.json')).mode & 0o777, 0o600);
  assert.equal(journal.total({ files }), 25);
  await journal.close();

  const restarted = new TransferJournal(dir, files);
  const loaded = await restarted.load();
  assert.deepEqual(loaded.offsets, { a: 20, b: 5 });
  assert.equal(loaded.seq, 3);
  await restarted.record('a', 30);
  await restarted.close();

  const completeLog = fs.readFileSync(path.join(dir, 'journal.log'));
  fs.appendFileSync(path.join(dir, 'journal.log'), '{"seq":4');
  const partial = new TransferJournal(dir, files);
  const partialLoad = await partial.load();
  assert.deepEqual(partialLoad.offsets, { a: 30, b: 5 });
  assert.equal(partialLoad.ignoredPartialLine, true);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'journal.log')), completeLog);
  await partial.record('a', 40);
  await partial.close();

  const reopened = new TransferJournal(dir, files);
  const reopenedLoad = await reopened.load();
  assert.deepEqual(reopenedLoad.offsets, { a: 40, b: 5 });
  assert.equal(reopenedLoad.seq, 5);
  await reopened.close();
});

test('journal detects complete-log checksum corruption', async t => {
  const dir = tempDir(t);
  const journal = new TransferJournal(dir, ['a']);
  await journal.record('a', 10);
  await journal.close();
  const logPath = path.join(dir, 'journal.log');
  const record = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  record.offset = 11;
  fs.writeFileSync(logPath, JSON.stringify(record) + '\n');

  const restarted = new TransferJournal(dir, ['a']);
  await assert.rejects(restarted.load(), error => error.code === 'TRANSFER_JOURNAL_CORRUPT' && error.corrupt === true);
});

test('journal reconciles actual part sizes without exceeding manifest sizes', async t => {
  const dir = tempDir(t);
  const files = [{ id: 'a', size: 100 }, { id: 'b', size: 50 }];
  const journal = new TransferJournal(dir, files);
  await journal.record('a', 80);
  await journal.record('b', 20);
  assert.deepEqual(await journal.reconcile({ a: 60, b: 45 }), { a: 60, b: 45 });
  assert.deepEqual(await journal.reconcile({ a: 150, b: 60 }), { a: 100, b: 50 });
  assert.equal(journal.total({ files }), 150);
  await journal.close();

  const restarted = new TransferJournal(dir, ['a', 'b']);
  await restarted.load();
  assert.deepEqual(restarted.getOffsets(), { a: 100, b: 50 });
  await restarted.close();
});
