'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { once } = require('node:events');

const ROOT = path.resolve(__dirname, '../../netdeck/desktop/real/lan');
const { DeviceIdentity } = require(path.join(ROOT, 'identity'));
const { TransferManager, MAX_PENDING_RECEIVE_OFFERS, MAX_PENDING_OFFERS_PER_PEER } = require(path.join(ROOT, 'transfer/manager'));
const {
  manifestHash, createSessionKey, sealFrame,
  writePlainFrame, openFrameCiphertext, FrameReader
} = require(path.join(ROOT, 'framing'));
const { CHUNK_SIZE, PROTOCOL_VERSION } = require(path.join(ROOT, 'constants'));

function sha(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitStatus(manager, transferId, expected, timeout = 12000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const status = manager.get(transferId).status;
    if (expected.includes(status)) return status;
    if (Date.now() > deadline) throw new Error('等待状态 ' + expected.join('/') + ' 超时；当前 ' + status + '：' + manager.get(transferId).error);
    await delay(20);
  }
}

async function waitEvent(emitter, event, predicate = () => true, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.removeListener(event, listener);
      reject(new Error('等待事件 ' + event + ' 超时'));
    }, timeout);
    const listener = value => {
      if (!predicate(value)) return;
      clearTimeout(timer);
      emitter.removeListener(event, listener);
      resolve(value);
    };
    emitter.on(event, listener);
  });
}

async function closeServer(server, sockets) {
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => server.close(resolve));
}

async function harness(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-lan-v2-test-'));
  const aData = path.join(base, 'a', 'lan-im');
  const bData = path.join(base, 'b', 'lan-im');
  const aIdentity = new DeviceIdentity(aData);
  const bIdentity = new DeviceIdentity(bData);
  let a = new TransferManager({
    dataDir: aData,
    identity: aIdentity,
    getContact: () => null,
    receiveBaseDir: () => path.join(base, 'a', 'inbox')
  });
  let b = new TransferManager({
    dataDir: bData,
    identity: bIdentity,
    getContact: () => null,
    receiveBaseDir: () => path.join(base, 'b', 'inbox')
  });
  const sockets = new Set();
  const wire = [];
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', chunk => wire.push(Buffer.from(chunk)));
    b.handleSocket(socket).catch(() => {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const contact = {
    ...bIdentity.publicInfo(),
    ip: '127.0.0.1',
    addresses: ['127.0.0.1'],
    dataPort: port,
    controlPort: port,
    username: 'receiver'
  };

  const state = {
    base, aData, bData, port, contact, server, sockets, wire,
    get a() { return a; },
    get b() { return b; },
    async restart() {
      await a.stop();
      await b.stop();
      a = new TransferManager({
        dataDir: aData,
        identity: new DeviceIdentity(aData),
        getContact: () => null,
        receiveBaseDir: () => path.join(base, 'a', 'inbox')
      });
      b = new TransferManager({
        dataDir: bData,
        identity: new DeviceIdentity(bData),
        getContact: () => null,
        receiveBaseDir: () => path.join(base, 'b', 'inbox')
      });
      await Promise.all([a.ready, b.ready]);
    }
  };

  t.after(async () => {
    await a.stop();
    await b.stop();
    await closeServer(server, sockets);
    await fsp.rm(base, { recursive: true, force: true });
  });
  return state;
}

function inboundOffer(prepared, senderIdentity, port, extra = {}) {
  return {
    ...prepared.offer,
    ...senderIdentity.publicInfo(),
    from_ip: '127.0.0.1',
    from_user: 'sender',
    addresses: ['127.0.0.1'],
    dataPort: port,
    controlPort: port,
    ...extra
  };
}

async function prepareReceived(h, filePath, saveDir) {
  const prepared = await h.a.createSend({ contact: h.contact, filePath });
  await h.b.receiveOffer(inboundOffer(prepared, new DeviceIdentity(h.aData), h.port));
  await fsp.mkdir(saveDir, { recursive: true });
  const accepted = await h.b.acceptReceive(prepared.transferId, saveDir);
  return { prepared, accepted };
}

async function completeNormally(h, prepared) {
  const senderDone = once(h.a, 'file-complete');
  const receiverDone = once(h.b, 'file-complete');
  await h.a.handleAccept(prepared.transferId, { dataPort: h.port });
  const [sent, received] = await Promise.all([senderDone, receiverDone]);
  return { sent, received };
}

function recordPath(h, manager, transferId) {
  return path.join(manager === h.a ? h.aData : h.bData, 'transfers-v2', transferId, 'record.json');
}

async function readEncodedFrame(iterator, key) {
  const frame = await iterator.next();
  assert.equal(frame.done, false);
  const value = frame.value;
  if (value.header.length === undefined && value.payload.length === 0) return value;
  if (value.header.length === undefined) assert.equal(value.payload.length, 28);
  if (value.payload.length === value.header.length) return value;
  assert.equal(value.payload.length, value.header.length + 28);
  return {
    header: value.header,
    payload: openFrameCiphertext(key, value.header, value.payload.subarray(0, 12), value.payload.subarray(12))
  };
}

test('单文件端到端、明文抓帧检查、事件与持久化权限', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'single-secret.bin');
  const plaintext = Buffer.concat([Buffer.from('NETDECK_SECRET_PLAYTEXT_'), crypto.randomBytes(CHUNK_SIZE + 913)]);
  fs.writeFileSync(source, plaintext);
  const saveDir = path.join(h.base, 'received');
  fs.mkdirSync(saveDir);

  const prepared = await h.a.createSend({ contact: h.contact, filePath: source });
  assert.equal(prepared.summary.protocol, PROTOCOL_VERSION);
  assert.equal(prepared.summary.fileSize, plaintext.length);
  assert.equal(prepared.offer.protocol, 2);
  assert.equal(prepared.offer.files.length, 1);
  assert.deepEqual(Object.keys(prepared.offer.files[0]).sort(), ['id', 'name', 'sha256', 'size']);
  assert.equal(prepared.offer.ephemeralPublicJwk.d, undefined);

  const record = JSON.parse(fs.readFileSync(recordPath(h, h.a, prepared.transferId), 'utf8'));
  assert.equal(fs.statSync(recordPath(h, h.a, prepared.transferId)).mode & 0o777, 0o600);
  assert.equal(record.ephemeralPrivateJwk.crv, 'X25519');
  assert.equal(typeof record.ephemeralPrivateJwk.d, 'string');

  const request = waitEvent(h.b, 'file-request');
  await h.b.receiveOffer(inboundOffer(prepared, new DeviceIdentity(h.aData), h.port));
  const requestPayload = await request;
  assert.equal(requestPayload.protocol, 2);
  assert.equal(requestPayload.from_ip, '127.0.0.1');
  assert.equal(requestPayload.fileName, path.basename(source));
  assert.equal(requestPayload.fileCount, 1);
  assert.equal(requestPayload.senderFingerprint, prepared.offer.senderFingerprint);
  await h.b.receiveOffer(inboundOffer(prepared, new DeviceIdentity(h.aData), h.port));

  const progress = [];
  h.a.on('file-progress', value => progress.push(value));
  const accepted = await h.b.acceptReceive(prepared.transferId, saveDir);
  assert.equal(accepted.savePath, path.join(saveDir, path.basename(source)));
  const { sent: [sent], received: [received] } = await completeNormally(h, prepared);
  assert.equal(sent.direction, 'send');
  assert.equal(received.direction, 'receive');
  assert.equal(received.savedPath, accepted.savePath);
  assert.equal(h.a.get(prepared.transferId).status, 'complete');
  assert.equal(h.b.get(prepared.transferId).status, 'complete');
  assert.deepEqual(fs.readFileSync(accepted.savePath), plaintext);
  assert.equal(fs.existsSync(path.join(h.bData, 'transfers-v2', prepared.transferId, 'journal')), false);
  assert.equal(fs.statSync(path.join(h.bData, 'transfers-v2', 'manager.log')).mode & 0o777, 0o600);

  const card = h.b.list()[0];
  for (const key of ['transferId', 'direction', 'type', 'fileName', 'isFolder', 'fileCount', 'totalSize', 'transferred', 'total', 'percent', 'speed', 'etaSeconds', 'status', 'error', 'pauseSource', 'recoverable', 'canPause', 'canResume', 'canCancel', 'canRetry', 'canOpen', 'canOpenFile', 'canOpenDirectory', 'contactIP', 'peerName', 'peerFingerprint', 'sourcePath', 'savedPath', 'updatedAt', 'protocol']) {
    assert.ok(Object.hasOwn(card, key), '缺少卡片字段 ' + key);
  }
  assert.equal(card.percent, 100);
  assert.equal(card.savedPath, accepted.savePath);
  assert.equal(card.peerFingerprint, new DeviceIdentity(h.aData).fingerprint);
  assert.equal(card.canOpenFile, true);
  assert.equal(card.canOpenDirectory, true);
  assert.equal(card.canCancel, false);
  assert.equal(card.canRetry, false);
  assert.equal(h.b.resolveOpenPath(prepared.transferId, 'file'), accepted.savePath);
  assert.equal(h.b.resolveOpenPath(prepared.transferId, 'directory'), saveDir);
  assert.equal(h.a.resolveOpenPath(prepared.transferId, 'file'), source);
  assert.equal(h.a.resolveOpenPath(prepared.transferId, 'directory'), h.base);
  assert.throws(() => h.b.resolveOpenPath(prepared.transferId, '../etc'), /无效的打开目标/);
  assert.ok(progress.length > 0);
  for (const value of progress) {
    for (const key of ['transferId', 'type', 'direction', 'fileName', 'isFolder', 'transferred', 'received', 'sent', 'total', 'percent', 'speed', 'bytesPerSecond', 'speedText', 'status']) {
      assert.ok(Object.hasOwn(value, key), '缺少进度字段 ' + key);
    }
  }

  const captured = Buffer.concat(h.wire);
  assert.equal(captured.includes(Buffer.from('NETDECK_SECRET_PLAYTEXT_')), false);
  assert.equal(captured.includes(Buffer.from(path.basename(source))), false);
  assert.equal(captured.includes(Buffer.from('"d":')), false);
});

test('文件夹递归传输，暂停保留 part 后 resume 完成', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const folder = path.join(h.base, 'folder-source');
  fs.mkdirSync(path.join(folder, 'nested'), { recursive: true });
  const first = crypto.randomBytes(CHUNK_SIZE * 2 + 77);
  const second = crypto.randomBytes(CHUNK_SIZE + 31);
  fs.writeFileSync(path.join(folder, 'nested', 'first.bin'), first);
  fs.writeFileSync(path.join(folder, 'second.bin'), second);
  const saveDir = path.join(h.base, 'folders');
  fs.mkdirSync(saveDir);

  const prepared = await h.a.createSend({ contact: h.contact, filePath: folder });
  assert.equal(prepared.summary.isFolder, true);
  assert.equal(prepared.summary.fileCount, 2);
  await h.b.receiveOffer(inboundOffer(prepared, new DeviceIdentity(h.aData), h.port));
  const accepted = await h.b.acceptReceive(prepared.transferId, saveDir);

  let paused = false;
  const pauseAtProgress = value => {
    if (paused || value.transferred < CHUNK_SIZE) return;
    paused = true;
    h.a.removeListener('file-progress', pauseAtProgress);
    h.a.pause(prepared.transferId);
  };
  h.a.on('file-progress', pauseAtProgress);
  await h.a.handleAccept(prepared.transferId, { dataPort: h.port });
  await waitStatus(h.a, prepared.transferId, ['paused']);
  const partial = h.b.get(prepared.transferId);
  assert.ok(partial.transferred > 0 && partial.transferred < partial.total);
  assert.equal(fs.existsSync(accepted.savePath), false);
  const task = h.b.transfers.get(prepared.transferId);
  assert.equal(fs.statSync(task.staging).isDirectory(), true);
  assert.equal(fs.existsSync(task.journalDir), true);

  h.a.resume(prepared.transferId);
  await waitStatus(h.a, prepared.transferId, ['complete']);
  await waitStatus(h.b, prepared.transferId, ['complete']);
  assert.deepEqual(fs.readFileSync(path.join(accepted.savePath, 'nested', 'first.bin')), first);
  assert.deepEqual(fs.readFileSync(path.join(accepted.savePath, 'second.bin')), second);
  assert.equal(fs.existsSync(task.staging), false);

  const emptyFolder = path.join(h.base, 'empty-folder');
  fs.mkdirSync(emptyFolder);
  const empty = await prepareReceived(h, emptyFolder, saveDir);
  await completeNormally(h, empty.prepared);
  assert.equal(fs.statSync(empty.accepted.savePath).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(empty.accepted.savePath), []);

  const manyFolder = path.join(h.base, 'many-folder');
  fs.mkdirSync(manyFolder);
  for (let i = 0; i < 300; i += 1) fs.writeFileSync(path.join(manyFolder, 'f-' + i + '.bin'), Buffer.alloc(0));
  const many = await prepareReceived(h, manyFolder, saveDir);
  await completeNormally(h, many.prepared);
  assert.equal(fs.readdirSync(many.accepted.savePath).length, 300);
});

test('指定块后 destroy，自动指数退避重连且 part offset 正确', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'resume-auto.bin');
  const plaintext = crypto.randomBytes(CHUNK_SIZE * 3 + 123);
  fs.writeFileSync(source, plaintext);
  const saveDir = path.join(h.base, 'auto');
  fs.mkdirSync(saveDir);
  const { prepared, accepted } = await prepareReceived(h, source, saveDir);

  let cut = false;
  const cutAtProgress = value => {
    if (cut || value.transferred < CHUNK_SIZE) return;
    cut = true;
    h.b.removeListener('file-progress', cutAtProgress);
    const receiveTask = h.b.transfers.get(prepared.transferId);
    receiveTask.socket.destroy();
  };
  h.b.on('file-progress', cutAtProgress);
  await h.a.handleAccept(prepared.transferId, { dataPort: h.port });
  await waitStatus(h.a, prepared.transferId, ['interrupted']);
  const interrupted = h.b.get(prepared.transferId);
  const fileId = interrupted.files[0].id;
  assert.equal(interrupted.offsets[fileId], CHUNK_SIZE);
  const receiveTask = h.b.transfers.get(prepared.transferId);
  assert.equal(fs.statSync(receiveTask.staging).size, CHUNK_SIZE);
  assert.equal(fs.existsSync(accepted.savePath), false);

  await waitStatus(h.a, prepared.transferId, ['complete']);
  await waitStatus(h.b, prepared.transferId, ['complete']);
  assert.deepEqual(fs.readFileSync(accepted.savePath), plaintext);
});

test('record/journal 重启恢复，手动 retry 从已有 offset 续传', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'restart.bin');
  const plaintext = crypto.randomBytes(CHUNK_SIZE * 3 + 9);
  fs.writeFileSync(source, plaintext);
  const saveDir = path.join(h.base, 'restart-out');
  fs.mkdirSync(saveDir);
  const { prepared, accepted } = await prepareReceived(h, source, saveDir);

  const stopAtProgress = value => {
    if (value.transferred < CHUNK_SIZE) return;
    h.a.removeListener('file-progress', stopAtProgress);
    h.a.pause(prepared.transferId);
  };
  h.a.on('file-progress', stopAtProgress);
  await h.a.handleAccept(prepared.transferId, { dataPort: h.port });
  await waitStatus(h.a, prepared.transferId, ['paused']);
  await waitStatus(h.b, prepared.transferId, ['interrupted']);
  const before = h.b.get(prepared.transferId);
  assert.ok(before.transferred >= CHUNK_SIZE);
  const journalDir = h.b.transfers.get(prepared.transferId).journalDir;
  assert.equal(fs.statSync(path.join(journalDir, 'journal.log')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(journalDir, 'snapshot.json')).mode & 0o777, 0o600);

  fs.appendFileSync(h.b.transfers.get(prepared.transferId).staging, crypto.randomBytes(CHUNK_SIZE + 91));
  await h.restart();
  const restoredSender = h.a.get(prepared.transferId);
  const restoredReceiver = h.b.get(prepared.transferId);
  assert.equal(restoredSender.status, 'paused');
  assert.equal(restoredReceiver.status, 'accepted');
  assert.equal(restoredReceiver.transferred, before.transferred);
  assert.equal(restoredReceiver.offsets[before.files[0].id], before.offsets[before.files[0].id]);
  h.a.retry(prepared.transferId);
  await waitStatus(h.a, prepared.transferId, ['complete']);
  await waitStatus(h.b, prepared.transferId, ['complete']);
  assert.deepEqual(fs.readFileSync(accepted.savePath), plaintext);
});

test('重复且已确认的旧 DATA 直接 ACK，不改变 part', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'duplicate.bin');
  const plaintext = crypto.randomBytes(CHUNK_SIZE * 2 + 17);
  fs.writeFileSync(source, plaintext);
  const saveDir = path.join(h.base, 'duplicate-out');
  fs.mkdirSync(saveDir);
  const { prepared, accepted } = await prepareReceived(h, source, saveDir);

  const pauseAtProgress = value => {
    if (value.transferred < CHUNK_SIZE) return;
    h.b.removeListener('file-progress', pauseAtProgress);
    h.b.pause(prepared.transferId);
  };
  h.b.on('file-progress', pauseAtProgress);
  await h.a.handleAccept(prepared.transferId, { dataPort: h.port });
  await waitStatus(h.b, prepared.transferId, ['paused']);
  await waitStatus(h.a, prepared.transferId, ['interrupted']);
  h.a.pause(prepared.transferId);
  await waitStatus(h.a, prepared.transferId, ['paused']);
  h.b.resume(prepared.transferId);

  const receiveTask = h.b.transfers.get(prepared.transferId);
  const receiveCard = h.b.get(prepared.transferId);
  const partBefore = fs.readFileSync(receiveTask.staging);
  assert.equal(partBefore.length, CHUNK_SIZE);
  const senderRecord = JSON.parse(fs.readFileSync(recordPath(h, h.a, prepared.transferId), 'utf8'));
  const receiverIdentity = new DeviceIdentity(h.bData);
  const context = 'netdeck-lan-v2|' + prepared.transferId + '|' + prepared.offer.manifestHash + '|' +
    prepared.offer.senderFingerprint + '|' + receiverIdentity.fingerprint;
  const key = createSessionKey(crypto.createPrivateKey({ key: senderRecord.ephemeralPrivateJwk, format: 'jwk' }), receiverIdentity.exchangePublicJwk, context);
  const socket = net.createConnection({ host: '127.0.0.1', port: h.port });
  h.sockets.add(socket);
  socket.on('error', () => {});
  await once(socket, 'connect');
  const iterator = new FrameReader().readFrames(socket);
  await writePlainFrame(socket, {
    v: PROTOCOL_VERSION, type: 'OPEN', protocol: PROTOCOL_VERSION,
    transferId: prepared.transferId, epoch: receiveCard.epoch,
    manifestHash: prepared.offer.manifestHash,
    ephemeralPublicJwk: prepared.offer.ephemeralPublicJwk,
    signature: prepared.offer.signature,
    senderFingerprint: prepared.offer.senderFingerprint
  });
  const ready = await readEncodedFrame(iterator, key);
  assert.equal(ready.header.type, 'READY');
  const duplicate = {
    v: PROTOCOL_VERSION, type: 'DATA', transferId: prepared.transferId,
    epoch: receiveCard.epoch, fileId: receiveCard.files[0].id,
    offset: 0, length: CHUNK_SIZE
  };
  await sealFrame(socket, key, duplicate, plaintext.subarray(0, CHUNK_SIZE));
  await sealFrame(socket, key, duplicate, plaintext.subarray(0, CHUNK_SIZE));
  for (let i = 0; i < 2; i += 1) {
    const ack = await readEncodedFrame(iterator, key);
    assert.equal(ack.header.type, 'OFFSET_ACK');
    assert.equal(ack.header.offset, 0);
    assert.equal(ack.header.length, 0);
  }
  assert.deepEqual(fs.readFileSync(receiveTask.staging), partBefore);
  socket.destroy();

  h.a.resume(prepared.transferId);
  await waitStatus(h.a, prepared.transferId, ['complete']);
  await waitStatus(h.b, prepared.transferId, ['complete']);
  assert.deepEqual(fs.readFileSync(accepted.savePath), plaintext);
});

test('错误签名、指纹、路径与符号链接offer拒绝', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'validation.bin');
  fs.writeFileSync(source, 'validation');
  const senderIdentity = new DeviceIdentity(h.aData);

  const badSignature = await h.a.createSend({ contact: h.contact, filePath: source });
  const signature = badSignature.offer.signature;
  await assert.rejects(
    h.b.receiveOffer(inboundOffer(badSignature, senderIdentity, h.port, { signature: (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1) })),
    /签名/
  );

  const badFingerprint = await h.a.createSend({ contact: h.contact, filePath: source });
  await assert.rejects(
    h.b.receiveOffer(inboundOffer(badFingerprint, senderIdentity, h.port, { senderFingerprint: '00:00' })),
    /指纹/
  );

  for (const name of ['../escape.bin', '.. /escape.bin', 'folder./file', 'folder /file', 'CON', 'nested/LPT1.txt']) {
    const traversal = await h.a.createSend({ contact: h.contact, filePath: source });
    const traversalOffer = inboundOffer(traversal, senderIdentity, h.port);
    traversalOffer.isFolder = true;
    traversalOffer.rootName = 'bundle';
    traversalOffer.files = [{ ...traversalOffer.files[0], name }];
    traversalOffer.manifestHash = manifestHash({
      rootName: traversalOffer.rootName,
      isFolder: true,
      files: traversalOffer.files.map(({ id, name, size, sha256 }) => ({ id, name, size, sha256 }))
    });
    traversalOffer.signature = senderIdentity.sign({
      transferId: traversalOffer.transferId,
      manifestHash: traversalOffer.manifestHash,
      ephemeralPublicJwk: traversalOffer.ephemeralPublicJwk,
      receiverFingerprint: new DeviceIdentity(h.bData).fingerprint,
      senderFingerprint: senderIdentity.fingerprint
    });
    await assert.rejects(h.b.receiveOffer(traversalOffer), /路径/, name);
  }

  const collision = await h.a.createSend({ contact: h.contact, filePath: source });
  const collisionOffer = inboundOffer(collision, senderIdentity, h.port);
  collisionOffer.isFolder = true;
  collisionOffer.rootName = 'collision';
  collisionOffer.files = [
    { id: 'a'.repeat(64), name: 'a<b', size: 1, sha256: 'b'.repeat(64) },
    { id: 'c'.repeat(64), name: 'a?b', size: 1, sha256: 'd'.repeat(64) }
  ];
  collisionOffer.totalSize = 2;
  collisionOffer.manifestHash = manifestHash({
    rootName: collisionOffer.rootName,
    isFolder: true,
    files: collisionOffer.files.map(({ id, name, size, sha256 }) => ({ id, name, size, sha256 }))
  });
  const signed = {
    transferId: collisionOffer.transferId,
    manifestHash: collisionOffer.manifestHash,
    ephemeralPublicJwk: collisionOffer.ephemeralPublicJwk,
    receiverFingerprint: new DeviceIdentity(h.bData).fingerprint,
    senderFingerprint: senderIdentity.fingerprint
  };
  collisionOffer.signature = senderIdentity.sign(signed);
  await assert.rejects(h.b.receiveOffer(collisionOffer), /重复/);

  const link = path.join(h.base, 'source-link');
  fs.symlinkSync(source, link);
  await assert.rejects(h.a.createSend({ contact: h.contact, filePath: link }), /符号链接/);
});

test('篡改 AEAD 帧拒绝且不发布目标', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'tamper.bin');
  fs.writeFileSync(source, crypto.randomBytes(4096));
  const saveDir = path.join(h.base, 'tamper-out');
  fs.mkdirSync(saveDir);
  const { prepared, accepted } = await prepareReceived(h, source, saveDir);
  const card = h.b.get(prepared.transferId);
  const failed = waitEvent(h.b, 'file-error', value => /authentication|认证|解密/.test(value.error));
  const socket = net.createConnection({ host: '127.0.0.1', port: h.port });
  h.sockets.add(socket);
  socket.on('error', () => {});
  await once(socket, 'connect');
  const iterator = new FrameReader().readFrames(socket);
  await writePlainFrame(socket, {
    v: PROTOCOL_VERSION, type: 'OPEN', protocol: PROTOCOL_VERSION,
    transferId: prepared.transferId, epoch: card.epoch,
    manifestHash: prepared.offer.manifestHash,
    ephemeralPublicJwk: prepared.offer.ephemeralPublicJwk,
    signature: prepared.offer.signature,
    senderFingerprint: prepared.offer.senderFingerprint
  });
  await iterator.next();
  await sealFrame(socket, crypto.randomBytes(32), {
    v: PROTOCOL_VERSION, type: 'DATA', transferId: prepared.transferId,
    epoch: card.epoch, fileId: card.files[0].id, offset: 0, length: 32
  }, Buffer.alloc(32, 65));
  const error = await failed;
  assert.match(error.error, /authentication|认证|解密/);
  assert.equal(fs.existsSync(accepted.savePath), false);
  assert.equal(fs.statSync(h.b.transfers.get(prepared.transferId).staging).size, 0);
  socket.destroy();
});

test('目标覆盖与源文件变化均被拒绝', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'no-overwrite.bin');
  fs.writeFileSync(source, 'original');
  const saveDir = path.join(h.base, 'no-overwrite-out');
  fs.mkdirSync(saveDir);
  const existing = path.join(saveDir, path.basename(source));
  fs.writeFileSync(existing, 'keep-me');

  const overwrite = await h.a.createSend({ contact: h.contact, filePath: source });
  await h.b.receiveOffer(inboundOffer(overwrite, new DeviceIdentity(h.aData), h.port));
  const overwriteError = waitEvent(h.b, 'file-error', value => value.transferId === overwrite.transferId);
  await assert.rejects(h.b.acceptReceive(overwrite.transferId, saveDir), /拒绝覆盖/);
  const errorCard = await overwriteError;
  assert.equal(errorCard.status, 'failed');
  assert.equal(errorCard.peerFingerprint, overwrite.offer.senderFingerprint);
  assert.equal(errorCard.canRetry, true);
  assert.equal(fs.readFileSync(existing, 'utf8'), 'keep-me');

  const changed = await h.a.createSend({ contact: h.contact, filePath: source });
  await h.b.receiveOffer(inboundOffer(changed, new DeviceIdentity(h.aData), h.port));
  const changedOut = path.join(h.base, 'changed-out');
  fs.mkdirSync(changedOut);
  const accepted = await h.b.acceptReceive(changed.transferId, changedOut);
  fs.writeFileSync(source, 'modified');
  await h.a.handleAccept(changed.transferId, { dataPort: h.port });
  await waitStatus(h.a, changed.transferId, ['failed']);
  assert.match(h.a.get(changed.transferId).error, /SHA256/);
  assert.equal(fs.existsSync(accepted.savePath), false);
  h.a.retry(changed.transferId);
  await waitStatus(h.a, changed.transferId, ['failed']);
  assert.match(h.a.get(changed.transferId).error, /SHA256/);
});

test('asked 五分钟后超时并删除记录，pause/cancel 清理符合状态机', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'expire.bin');
  fs.writeFileSync(source, 'expire');
  const prepared = await h.a.createSend({ contact: h.contact, filePath: source });
  const expiredDir = path.dirname(recordPath(h, h.a, prepared.transferId));
  h.a.transfers.get(prepared.transferId).askedAt = Date.now() - 5 * 60 * 1000 - 1;
  await h.a.sweepAskedTransfers();
  assert.equal(h.a.get(prepared.transferId), null);
  assert.equal(fs.existsSync(expiredDir), false);

  const pending = await h.a.createSend({ contact: h.contact, filePath: source });
  await h.b.receiveOffer(inboundOffer(pending, new DeviceIdentity(h.aData), h.port));
  const receiveDir = path.dirname(recordPath(h, h.b, pending.transferId));
  h.b.transfers.get(pending.transferId).askedAt = Date.now() - 5 * 60 * 1000 - 1;
  await h.b.sweepAskedTransfers();
  assert.equal(h.b.get(pending.transferId), null);
  assert.equal(fs.existsSync(receiveDir), false);

  const second = path.join(h.base, 'cancel.bin');
  fs.writeFileSync(second, 'cancel');
  const received = await prepareReceived(h, second, path.join(h.base, 'cancel-out'));
  const task = h.b.transfers.get(received.prepared.transferId);
  const staging = task.staging;
  await h.b.cancel(received.prepared.transferId);
  assert.equal(h.b.get(received.prepared.transferId).status, 'cancelled');
  assert.equal(fs.existsSync(staging), false);
  assert.equal(fs.existsSync(task.journalDir), false);
});

test('陌生发送方的未接受要约受单地址与全局上限约束', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'offer-limits.bin');
  fs.writeFileSync(source, 'limits');
  const sender = new DeviceIdentity(h.aData);
  const offers = [];
  for (let i = 0; i < MAX_PENDING_OFFERS_PER_PEER + 2; i += 1) {
    const prepared = await h.a.createSend({ contact: h.contact, filePath: source });
    offers.push(inboundOffer(prepared, sender, h.port));
  }
  for (const offer of offers.slice(0, MAX_PENDING_OFFERS_PER_PEER)) await h.b.receiveOffer(offer);
  await assert.rejects(h.b.receiveOffer(offers[MAX_PENDING_OFFERS_PER_PEER]), /待处理文件请求过多/);
  for (let i = h.b.transfers.size; i < MAX_PENDING_RECEIVE_OFFERS; i += 1) {
    h.b.transfers.set('filler-' + i, {
      transferId: 'filler-' + i, direction: 'receive', status: 'asked',
      peer: { ip: '10.0.' + Math.floor(i / 250) + '.' + (i % 250) + '.1' }
    });
  }
  await assert.rejects(h.b.receiveOffer(offers[MAX_PENDING_OFFERS_PER_PEER + 1]), /待处理文件请求过多/);
  assert.equal(h.b.transfers.size, MAX_PENDING_RECEIVE_OFFERS);
});

test('接收端继续信令可恢复发送端，且不会覆盖发送端本地暂停', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'peer-resume.bin');
  const plaintext = crypto.randomBytes(CHUNK_SIZE * 6 + 33);
  fs.writeFileSync(source, plaintext);
  const saveDir = path.join(h.base, 'peer-resume-out');
  fs.mkdirSync(saveDir);
  const { prepared, accepted } = await prepareReceived(h, source, saveDir);

  h.b.on('resume-request', payload => {
    h.a.resumeFromPeer(payload.transferId).catch(() => {});
  });
  const pauseAtProgress = value => {
    if (value.transferred < CHUNK_SIZE) return;
    h.b.removeListener('file-progress', pauseAtProgress);
    h.b.pause(prepared.transferId);
  };
  h.b.on('file-progress', pauseAtProgress);
  await h.a.handleAccept(prepared.transferId, { dataPort: h.port });
  await waitStatus(h.b, prepared.transferId, ['paused']);
  await h.a.pauseFromPeer(prepared.transferId);
  await waitStatus(h.a, prepared.transferId, ['paused']);
  h.b.resume(prepared.transferId);
  await waitStatus(h.a, prepared.transferId, ['complete']);
  await waitStatus(h.b, prepared.transferId, ['complete']);
  assert.deepEqual(fs.readFileSync(accepted.savePath), plaintext);

  const localSource = path.join(h.base, 'local-pause.bin');
  fs.writeFileSync(localSource, crypto.randomBytes(CHUNK_SIZE * 4 + 9));
  const local = await prepareReceived(h, localSource, path.join(h.base, 'local-pause-out'));
  const localPause = value => {
    if (value.transferred < CHUNK_SIZE) return;
    h.a.removeListener('file-progress', localPause);
    h.a.pause(local.prepared.transferId);
  };
  h.a.on('file-progress', localPause);
  await h.a.handleAccept(local.prepared.transferId, { dataPort: h.port });
  await waitStatus(h.a, local.prepared.transferId, ['paused']);
  await h.a.resumeFromPeer(local.prepared.transferId);
  await delay(100);
  assert.equal(h.a.get(local.prepared.transferId).status, 'paused');
  h.a.resume(local.prepared.transferId);
  await waitStatus(h.a, local.prepared.transferId, ['complete']);
  await waitStatus(h.b, local.prepared.transferId, ['complete']);
  assert.deepEqual(fs.readFileSync(local.accepted.savePath), fs.readFileSync(localSource));
});

test('同一传输拒绝重复活动连接，原连接仍可完成', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'duplicate-open.bin');
  const plaintext = crypto.randomBytes(CHUNK_SIZE * 2 + 7);
  fs.writeFileSync(source, plaintext);
  const saveDir = path.join(h.base, 'duplicate-open-out');
  fs.mkdirSync(saveDir);
  const { prepared, accepted } = await prepareReceived(h, source, saveDir);
  const card = h.b.get(prepared.transferId);
  const senderRecord = JSON.parse(fs.readFileSync(recordPath(h, h.a, prepared.transferId), 'utf8'));
  const receiverIdentity = new DeviceIdentity(h.bData);
  const context = 'netdeck-lan-v2|' + prepared.transferId + '|' + prepared.offer.manifestHash + '|' +
    prepared.offer.senderFingerprint + '|' + receiverIdentity.fingerprint;
  const key = createSessionKey(crypto.createPrivateKey({ key: senderRecord.ephemeralPrivateJwk, format: 'jwk' }), receiverIdentity.exchangePublicJwk, context);
  const open = {
    v: PROTOCOL_VERSION, type: 'OPEN', protocol: PROTOCOL_VERSION,
    transferId: prepared.transferId, epoch: card.epoch,
    manifestHash: prepared.offer.manifestHash,
    ephemeralPublicJwk: prepared.offer.ephemeralPublicJwk,
    signature: prepared.offer.signature,
    senderFingerprint: prepared.offer.senderFingerprint
  };

  const first = net.createConnection({ host: '127.0.0.1', port: h.port });
  h.sockets.add(first);
  first.on('error', () => {});
  await once(first, 'connect');
  const firstReader = new FrameReader().readFrames(first);
  await writePlainFrame(first, open);
  assert.equal((await readEncodedFrame(firstReader, key)).header.type, 'READY');

  const second = net.createConnection({ host: '127.0.0.1', port: h.port });
  h.sockets.add(second);
  second.on('error', () => {});
  await once(second, 'connect');
  const secondClosed = once(second, 'close');
  await writePlainFrame(second, open);
  await secondClosed;

  for (let offset = 0; offset < plaintext.length; offset += CHUNK_SIZE) {
    const length = Math.min(CHUNK_SIZE, plaintext.length - offset);
    await sealFrame(first, key, {
      v: PROTOCOL_VERSION, type: 'DATA', transferId: prepared.transferId,
      epoch: card.epoch, fileId: card.files[0].id, offset, length
    }, plaintext.subarray(offset, offset + length));
    const ack = await readEncodedFrame(firstReader, key);
    assert.equal(ack.header.type, 'OFFSET_ACK');
    assert.equal(ack.header.offset, offset);
  }
  await sealFrame(first, key, { v: PROTOCOL_VERSION, type: 'FINALIZE', transferId: prepared.transferId, epoch: card.epoch });
  const finalAck = await readEncodedFrame(firstReader, key);
  assert.equal(finalAck.header.type, 'FINALIZE_ACK');
  await waitStatus(h.b, prepared.transferId, ['complete']);
  assert.deepEqual(fs.readFileSync(accepted.savePath), plaintext);
});

test('未完成 OPEN 握手的连接也计入并发上限', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const idle = [];
  for (let i = 0; i < 8; i += 1) {
    const socket = net.createConnection({ host: '127.0.0.1', port: h.port });
    h.sockets.add(socket);
    socket.on('error', () => {});
    await once(socket, 'connect');
    idle.push(socket);
  }
  const deadline = Date.now() + 2000;
  while (h.b.activeSockets.size < 8 && Date.now() < deadline) await delay(10);
  assert.equal(h.b.activeSockets.size, 8);

  const rejected = net.createConnection({ host: '127.0.0.1', port: h.port });
  h.sockets.add(rejected);
  rejected.on('error', () => {});
  await once(rejected, 'connect');
  const closed = once(rejected, 'close');
  await closed;
  for (const socket of idle) socket.destroy();
});

test('rename 后完成记录未落盘时，重启校验已发布文件并补记完成', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'published.bin');
  const plaintext = crypto.randomBytes(CHUNK_SIZE + 71);
  fs.writeFileSync(source, plaintext);
  const saveDir = path.join(h.base, 'published-out');
  fs.mkdirSync(saveDir);
  const { prepared, accepted } = await prepareReceived(h, source, saveDir);
  await completeNormally(h, prepared);

  const file = recordPath(h, h.b, prepared.transferId);
  const stale = JSON.parse(fs.readFileSync(file, 'utf8'));
  stale.status = 'transferring';
  stale.transferred = 0;
  stale.offsets = Object.fromEntries(stale.files.map(item => [item.id, 0]));
  fs.writeFileSync(file, JSON.stringify(stale, null, 2));
  await h.b.stop();

  const recovered = new TransferManager({
    dataDir: h.bData,
    identity: new DeviceIdentity(h.bData),
    getContact: () => null,
    receiveBaseDir: () => path.join(h.base, 'b', 'inbox')
  });
  try {
    await recovered.ready;
    assert.equal(recovered.get(prepared.transferId).status, 'complete');
    assert.equal(recovered.get(prepared.transferId).transferred, plaintext.length);
    assert.deepEqual(fs.readFileSync(accepted.savePath), plaintext);
  } finally {
    await recovered.stop();
  }
});

test('取消与最终发布竞争时不会留下已取消却已发布的文件', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const source = path.join(h.base, 'commit-race.bin');
  const plaintext = crypto.randomBytes(CHUNK_SIZE + 17);
  fs.writeFileSync(source, plaintext);
  const saveDir = path.join(h.base, 'commit-race-out');
  fs.mkdirSync(saveDir);
  const { prepared, accepted } = await prepareReceived(h, source, saveDir);
  const task = h.b.transfers.get(prepared.transferId);
  const originalRename = fsp.rename;
  let entered;
  let release;
  const renameEntered = new Promise(resolve => { entered = resolve; });
  const renameReleased = new Promise(resolve => { release = resolve; });
  fsp.rename = async (from, to) => {
    if (from === task.staging && to === task.saveRoot) {
      entered();
      await renameReleased;
    }
    return originalRename(from, to);
  };
  try {
    const receiverDone = once(h.b, 'file-complete');
    const sending = h.a.handleAccept(prepared.transferId, { dataPort: h.port });
    await renameEntered;
    const cancellation = h.b.cancel(prepared.transferId);
    await delay(20);
    release();
    await cancellation;
    await sending;
    await receiverDone;
    assert.equal(h.b.get(prepared.transferId).status, 'complete');
    assert.deepEqual(fs.readFileSync(accepted.savePath), plaintext);
  } finally {
    release();
    fsp.rename = originalRename;
  }
});

/* 2.9.11 的 Windows 实机验收在接收端主进程 stderr 抓到两条 DEP0137「Closing file descriptor
   on garbage collection」：完成接收后要对 saveRoot 所在目录 fsync，而 Windows 上目录句柄
   能打开、fsync 必抛，close() 当时和 sync() 挤在同一个 try 里，一抛就被空 catch 吞掉。
   Linux 上目录 fsync 是成功的，所以这条只能靠模拟平台行为来锁住。 */
test('目录 fsync 抛错（Windows 行为）时接收照常完成，且不漏文件句柄', { timeout: 20000 }, async t => {
  const h = await harness(t);
  const originalOpen = fsp.open;
  const dirHandles = [];
  fsp.open = async (...args) => {
    const handle = await originalOpen(...args);
    let isDirectory = false;
    try {
      isDirectory = (await fsp.lstat(args[0])).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) return handle;
    let closed = false;
    const originalClose = handle.close.bind(handle);
    handle.close = async () => {
      closed = true;
      return originalClose();
    };
    handle.sync = () => Promise.reject(Object.assign(new Error('simulated Windows fsync on directory'), { code: 'EISDIR' }));
    dirHandles.push({ target: args[0], closed: () => closed });
    return handle;
  };
  t.after(() => {
    fsp.open = originalOpen;
  });
  const source = path.join(h.base, 'fsync-fail.bin');
  const plaintext = crypto.randomBytes(9000);
  fs.writeFileSync(source, plaintext);
  const saveDir = path.join(h.base, 'fsync-fail-out');
  const { prepared } = await prepareReceived(h, source, saveDir);
  await completeNormally(h, prepared);
  assert.equal(h.b.get(prepared.transferId).status, 'complete');
  assert.deepEqual(fs.readFileSync(path.join(saveDir, 'fsync-fail.bin')), plaintext);
  assert.ok(dirHandles.length > 0, '接收完成路径应当真的打开过目录句柄');
  const leaked = dirHandles.filter(item => !item.closed()).map(item => item.target);
  assert.deepEqual(leaked, [], '目录 fsync 失败也要关闭句柄，否则 Windows 每完成一次接收漏一个 fd');
});
