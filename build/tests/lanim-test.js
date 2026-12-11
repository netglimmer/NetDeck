'use strict';

/* NetDeck LAN protocol 2 integration tests. All peer-to-peer checks below use
   real LanIM instances, signed control messages and the real TCP data channel. */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { LanIM } = require('../../netdeck/desktop/real/lan-im');
const { Backend } = require('../../netdeck/desktop/real/backend');
const { DeviceIdentity } = require('../../netdeck/desktop/real/lan/identity');
const { openFrameCiphertext } = require('../../netdeck/desktop/real/lan/framing');
const {
  APP_NAMESPACE,
  PROTOCOL_VERSION,
  CHUNK_SIZE
} = require('../../netdeck/desktop/real/lan/constants');

const LOOPBACK = '127.0.0.1';
const TEST_TIMEOUT = 30000;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function tempRoot(t, label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-lanim-v2-' + label + '-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('等待超时：' + description);
    await delay(20);
  }
}

function waitEvent(emitter, name, predicate = () => true, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const listener = value => {
      if (!predicate(value)) return;
      clearTimeout(timer);
      emitter.removeListener(name, listener);
      resolve(value);
    };
    const timer = setTimeout(() => {
      emitter.removeListener(name, listener);
      reject(new Error('等待事件超时：' + name));
    }, timeout);
    emitter.on(name, listener);
  });
}

function tcpAvailable(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, LOOPBACK, () => server.close(() => resolve(true)));
  });
}

function udpAvailable(port) {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', () => resolve(false));
    socket.bind(port, () => socket.close(() => resolve(true)));
  });
}

async function freeBase(excluded = []) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const base = 28000 + Math.floor(Math.random() * 26000);
    if (excluded.some(other => Math.abs(other - base) < 3)) continue;
    if (!await udpAvailable(base)) continue;
    if (!await tcpAvailable(base + 1)) continue;
    if (!await tcpAvailable(base + 2)) continue;
    return base;
  }
  throw new Error('无法找到可用的发现/控制/数据端口区段');
}

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, LOOPBACK, () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function stopInstances(instances) {
  await Promise.allSettled(instances.filter(Boolean).map(instance => instance.stop()));
}

async function makeLan(t, root, name) {
  const instance = new LanIM({ dataDir: path.join(root, name), getStack: () => 'v4' });
  return instance;
}

async function startPair(t, label = 'pair') {
  const root = tempRoot(t, label);
  const baseA = await freeBase();
  const baseB = await freeBase([baseA]);
  const a = await makeLan(t, root, 'a');
  const b = await makeLan(t, root, 'b');
  a.config.port = baseA;
  b.config.port = baseB;
  a.saveConfig();
  b.saveConfig();
  t.after(() => stopInstances([a, b]));
  const startedA = await a.start();
  assert.equal(startedA.ok, true, startedA.error);
  const startedB = await b.start();
  assert.equal(startedB.ok, true, startedB.error);
  assert.notEqual(a.getPort(), b.getPort());
  return { root, a, b };
}

function loopbackEnvelope(sender, type, extra) {
  return sender.envelope(type, Object.assign({
    from_ip: LOOPBACK,
    addresses: [LOOPBACK]
  }, extra || {}));
}

function assertSignedControl(message, identity) {
  assert.equal(message.app, APP_NAMESPACE);
  assert.equal(message.protocol, PROTOCOL_VERSION);
  assert.equal(typeof message.sig, 'string');
  const unsigned = Object.assign({}, message);
  delete unsigned.sig;
  assert.equal(identity.verify(unsigned, message.sig, message.signPublicJwk), true);
}

async function sendObservedDatagram(sender, receiver, message) {
  assert.ok(sender.discoverySocket, '发送端必须已启动');
  assert.ok(receiver.discoverySocket, '接收端必须已启动');
  const payload = Buffer.from(JSON.stringify(message));
  const observed = new Promise((resolve, reject) => {
    const listener = raw => {
      if (!raw.equals(payload)) return;
      clearTimeout(timer);
      receiver.discoverySocket.removeListener('message', listener);
      resolve();
    };
    const timer = setTimeout(() => {
      receiver.discoverySocket.removeListener('message', listener);
      reject(new Error('UDP 报文未到达接收端'));
    }, 5000);
    receiver.discoverySocket.on('message', listener);
  });
  await new Promise((resolve, reject) => {
    sender.discoverySocket.send(payload, receiver.getPort(), LOOPBACK, error => error ? reject(error) : resolve());
  });
  /* LanIM's message handler was registered first, so observation also means
     this datagram has finished its synchronous validation/contact update. */
  await observed;
}

async function linkPair(a, b) {
  const hello = a.protectControl(loopbackEnvelope(a, 'HELLO'));
  await sendObservedDatagram(a, b, hello);
  await waitFor(() => b.resolveContact(a.identity.fingerprint), 'B 通过签名 HELLO 发现 A');
  const added = await a.addContactByIP(LOOPBACK, { controlPort: b.controlPort });
  assert.equal(added.ok, true, added.error);
  assert.equal(added.contact.fingerprint, b.identity.fingerprint);
  return { contactA: added.contact, contactB: b.resolveContact(a.identity.fingerprint) };
}

function captureSignedControls(instance, types, output) {
  const original = instance.protectControl.bind(instance);
  instance.protectControl = message => {
    const signed = original(message);
    if (types.includes(message.type)) output.push(signed);
    return signed;
  };
}

function parseOutgoingFrames(wire) {
  const frames = [];
  let offset = 0;
  while (offset < wire.length) {
    assert.ok(offset + 4 <= wire.length, '帧长度前缀不完整');
    const headerLength = wire.readUInt32BE(offset);
    offset += 4;
    assert.ok(headerLength > 0 && offset + headerLength <= wire.length, '帧头长度无效');
    const header = JSON.parse(wire.subarray(offset, offset + headerLength).toString('utf8'));
    offset += headerLength;
    const payloadLength = header.type === 'OPEN' ? header.length : header.length + 12 + 16;
    assert.ok(offset + payloadLength <= wire.length, '帧载荷不完整');
    frames.push({ header, payload: wire.subarray(offset, offset + payloadLength) });
    offset += payloadLength;
  }
  return frames;
}

async function tcpConnects(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: LOOPBACK, port });
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 750);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

test('默认配置仅启用协议 2，仅 IPv6 栈拒绝启动', async t => {
  const root = tempRoot(t, 'defaults');
  const lan = await makeLan(t, root, 'default');
  const config = lan.getConfig();
  const state = lan.getState();

  assert.equal(config.port, 2425);
  assert.equal(config.controlPort, 2426);
  assert.equal(config.dataPort, 2427);
  assert.equal(config.username, os.hostname());
  assert.equal(config.autoStart, true);
  assert.equal(config.bindIP, '');
  assert.equal(config.securityFingerprint, state.securityFingerprint);
  assert.equal(state.protocol, PROTOCOL_VERSION);
  assert.match(state.securityFingerprint, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.match(lan.config.deviceId, /^[a-f0-9]{32}$/);
  assert.equal(fs.existsSync(path.join(lan.dataDir, 'config.json')), true);
  assert.equal(fs.existsSync(path.join(lan.dataDir, 'device-identity.json')), true);
  assert.equal(fs.existsSync(path.join(lan.dataDir, 'shared.key')), false);

  const v6 = new LanIM({ dataDir: path.join(root, 'v6'), getStack: () => 'v6' });
  t.after(() => stopInstances([lan, v6]));
  const rejected = await v6.start();
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /IPv4/);
  assert.equal(v6.running, false);
  assert.equal(v6.discoverySocket, null);
  assert.equal(v6.controlServer, null);
  assert.equal(v6.dataServer, null);
});

test('固定本机 IPv4 持久化并统一发现、控制、数据监听和出站源地址', async t => {
  const root = tempRoot(t, 'bind-ip');
  const lan = await makeLan(t, root, 'bound');
  const base = await freeBase();
  lan.config.port = base;
  lan.saveConfig();
  t.after(() => stopInstances([lan]));
  assert.equal((await lan.start()).ok, true);

  const updated = await lan.updateConfig({ bindIP: LOOPBACK });
  assert.equal(updated.bindIP, LOOPBACK);
  assert.equal(updated.restarted, true);
  assert.equal(lan.getState().ip, LOOPBACK);
  assert.equal(lan.getState().bindIP, LOOPBACK);
  assert.equal(lan.discoverySocket.address().address, LOOPBACK);
  assert.equal(lan.controlServer.address().address, LOOPBACK);
  assert.equal(lan.dataServer.address().address, LOOPBACK);
  assert.equal(lan.transferManager.localAddress(), LOOPBACK);

  const envelope = lan.envelope('HELLO');
  assert.equal(envelope.from_ip, LOOPBACK);
  assert.deepEqual(envelope.addresses, [LOOPBACK]);
  const stored = JSON.parse(fs.readFileSync(path.join(lan.dataDir, 'config.json'), 'utf8'));
  assert.equal(stored.bindIP, LOOPBACK);
  const restored = new LanIM({ dataDir: path.join(root, 'bound'), getStack: () => 'v4' });
  t.after(() => stopInstances([restored]));
  assert.equal(restored.getConfig().bindIP, LOOPBACK);

  await assert.rejects(lan.updateConfig({ bindIP: '203.0.113.199' }), /本机当前可用的 IPv4/);
  assert.equal(lan.getConfig().bindIP, LOOPBACK);
  assert.equal(lan.getConfig().port, base);

  const blockedBase = await freeBase([base]);
  const blocker = net.createServer();
  t.after(() => new Promise(resolve => blocker.close(() => resolve())));
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(blockedBase + 1, LOOPBACK, resolve);
  });
  await assert.rejects(lan.updateConfig({ port: blockedBase }), /端口切换失败/);
  assert.equal(lan.getConfig().port, base, '监听失败必须回滚端口');
  assert.equal(lan.getConfig().bindIP, LOOPBACK, '监听失败必须回滚网卡');
  assert.equal(lan.running, true);
  assert.equal(lan.discoverySocket.address().address, LOOPBACK);
  assert.equal(lan.controlServer.address().address, LOOPBACK);
  assert.equal(lan.dataServer.address().address, LOOPBACK);

  const automatic = await lan.updateConfig({ bindIP: '' });
  assert.equal(automatic.bindIP, '');
  assert.equal(automatic.restarted, true);
});

test('自动发现广播按各网卡子网宣告对应 IPv4 来源', async t => {
  const root = tempRoot(t, 'broadcast-source');
  const lan = await makeLan(t, root, 'broadcast');
  t.after(() => stopInstances([lan]));
  const captures = [];
  lan.discoverySocket = {
    send(payload, port, host, callback) {
      captures.push({ message: JSON.parse(payload.toString('utf8')), port, host });
      callback();
    }
  };
  lan.broadcast(lan.envelope('HELLO'));
  const toInt = value => value.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
  const toIP = value => [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
  for (const iface of lan.getConfig().interfaces) {
    const address = toInt(iface.address);
    const mask = toInt(iface.netmask);
    const target = toIP((address & mask) | ((~mask) >>> 0));
    const sent = captures.find(item => item.host === target && item.message.from_ip === iface.address);
    assert.ok(sent, iface.address + ' 的子网广播必须宣告同源地址');
    assertSignedControl(sent.message, lan.identity);
  }
});

test('真实实例签名 HELLO/NAMECARD 发现，拒绝明文与旧 app 命名空间', async t => {
  const { a, b } = await startPair(t, 'discovery');
  const security = [];
  b.on('security', event => security.push(event));

  const plain = loopbackEnvelope(a, 'HELLO', {
    protocol: PROTOCOL_VERSION,
    from_user: 'PlainGhost',
    timestamp: Date.now()
  });
  delete plain.signPublicJwk;
  delete plain.exchangePublicJwk;
  delete plain.fingerprint;
  await sendObservedDatagram(a, b, plain);
  assert.equal(b.getContacts().length, 0, '明文 HELLO 不得创建联系人');
  assert.ok(security.some(event => event.kind === 'plaintext-rejected'));

  const legacy = loopbackEnvelope(a, 'HELLO', { from_user: 'LegacyGhost' });
  legacy.app = 'ipop-lanim';
  legacy.sig = a.identity.sign(legacy);
  await sendObservedDatagram(a, b, legacy);
  assert.equal(b.getContacts().length, 0, '旧 app 命名空间即使带签名也不得创建联系人');

  const hello = a.protectControl(loopbackEnvelope(a, 'HELLO', {
    from_user: 'Alice-Discovery',
    avatar: 'preset:3'
  }));
  assertSignedControl(hello, a.identity);
  await sendObservedDatagram(a, b, hello);
  const contact = await waitFor(
    () => b.resolveContact(a.identity.fingerprint),
    '签名 HELLO 创建协议 2 联系人'
  );
  assert.equal(contact.ip, LOOPBACK);
  assert.equal(contact.deviceId, a.identity.fingerprint);
  assert.equal(contact.status, 'online');
  assert.equal(contact.source, 'discovery');
  assert.equal(contact.controlPort, a.controlPort);
  assert.equal(contact.dataPort, a.dataPort);
  assert.equal(contact.signPublicJwk.crv, 'Ed25519');
  assert.equal(contact.exchangePublicJwk.crv, 'X25519');
  assert.equal(contact.signPublicJwk.d, undefined);
  assert.equal(contact.exchangePublicJwk.d, undefined);

  a.config.username = 'Alice-Namecard';
  a.config.avatar = 'preset:6';
  a.saveConfig();
  const namecard = a.protectControl(loopbackEnvelope(a, 'NAMECARD'));
  assertSignedControl(namecard, a.identity);
  await sendObservedDatagram(a, b, namecard);
  await waitFor(
    () => b.resolveContact(a.identity.fingerprint).username === 'Alice-Namecard',
    '签名 NAMECARD 更新联系人'
  );
  assert.equal(b.getContacts().length, 1, 'HELLO/NAMECARD 必须按 fingerprint 复用同一联系人');
  assert.equal(b.resolveContact(a.identity.fingerprint).peerAvatar, 'preset:6');
});

test('发现报文重复投递静默去重，状态变更控制报文仍拒绝重放', async t => {
  const { a, b } = await startPair(t, 'duplicate-discovery');
  const security = [];
  b.on('security', event => security.push(event));

  const hello = a.protectControl(loopbackEnvelope(a, 'HELLO', {
    from_user: 'Alice-Duplicate-Discovery'
  }));
  await sendObservedDatagram(a, b, hello);
  await sendObservedDatagram(a, b, hello);
  const contact = await waitFor(
    () => b.resolveContact(a.identity.fingerprint),
    '重复 HELLO 仍只创建一个联系人'
  );
  assert.equal(contact.username, 'Alice-Duplicate-Discovery');
  assert.equal(b.getContacts().length, 1);
  assert.equal(b.securityCounts.replay || 0, 0, '广播/组播重复发现报文不得计为重放攻击');
  assert.equal(security.some(event => event.kind === 'replay'), false);

  const msg = a.protectControl(loopbackEnvelope(a, 'MSG', {
    id: 'replay-guard-message',
    to_id: b.identity.fingerprint,
    content: 'only-once',
    msgType: 'text'
  }));
  assert.ok(b.unprotectControl(msg, LOOPBACK));
  assert.equal(b.unprotectControl(msg, LOOPBACK), null);
  assert.equal(b.securityCounts.replay, 1, 'MSG 等状态变更报文必须保留严格重放保护');
  assert.ok(security.some(event => event.kind === 'replay'));
});

test('手动 IP 探测使用签名 PING/PONG 并写入 devices.json', async t => {
  const { root, a, b } = await startPair(t, 'manual');
  const sent = [];
  const received = [];
  captureSignedControls(a, ['PING'], sent);
  captureSignedControls(b, ['PONG'], received);

  const result = await a.addContactByIP(LOOPBACK, { controlPort: b.controlPort });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.contact.protocol, PROTOCOL_VERSION);
  assert.equal(result.contact.ip, LOOPBACK);
  assert.equal(result.contact.source, 'manual');
  assert.equal(result.contact.status, 'online');
  assert.equal(result.contact.fingerprint, b.identity.fingerprint);
  assert.equal(result.contact.controlPort, b.controlPort);
  assert.equal(result.contact.dataPort, b.dataPort);
  assert.equal(result.contact.reachable, true);

  assert.equal(sent.length, 1);
  assert.equal(received.length, 1);
  assertSignedControl(sent[0], a.identity);
  assertSignedControl(received[0], b.identity);
  assert.equal(sent[0].fingerprint, a.identity.fingerprint);
  assert.equal(received[0].fingerprint, b.identity.fingerprint);

  a.saveContacts();
  const devicesPath = path.join(a.dataDir, 'devices.json');
  const stored = JSON.parse(fs.readFileSync(devicesPath, 'utf8'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].protocol, PROTOCOL_VERSION);
  assert.equal(stored[0].deviceId, b.identity.fingerprint);
  assert.equal(stored[0].fingerprint, b.identity.fingerprint);
  assert.equal(stored[0].signPublicJwk.crv, 'Ed25519');
  assert.equal(stored[0].exchangePublicJwk.crv, 'X25519');
  assert.equal(stored[0].signPublicJwk.d, undefined);
  assert.equal(stored[0].exchangePublicJwk.d, undefined);
  assert.equal(fs.existsSync(path.join(root, 'a', 'lan-im', 'contacts.json')), false);
});

test('fingerprint 多地址/多来源去重，忽略旧 contacts.json，墓碑按指纹持久化', async t => {
  const root = tempRoot(t, 'contacts');
  const dataDir = path.join(root, 'local');
  fs.mkdirSync(path.join(dataDir, 'lan-im'), { recursive: true });
  const legacyContacts = [{ deviceId: 'legacy-device', ip: '198.51.100.250', username: 'Legacy' }];
  const legacyPath = path.join(dataDir, 'lan-im', 'contacts.json');
  fs.writeFileSync(legacyPath, JSON.stringify(legacyContacts));

  const lan = await makeLan(t, root, 'local');
  t.after(() => stopInstances([lan]));
  assert.deepEqual(lan.getContacts(), [], '构造时不得读取旧 contacts.json');

  const firstIdentity = new DeviceIdentity(path.join(root, 'peer-1'));
  const secondIdentity = new DeviceIdentity(path.join(root, 'peer-2'));
  const firstInfo = firstIdentity.publicInfo();
  const first = lan.touch(Object.assign({}, firstInfo, {
    ip: '198.51.100.10',
    addresses: ['198.51.100.10', '198.51.100.11'],
    username: 'SameName',
    controlPort: 25001,
    dataPort: 25002,
    port: 25000,
    source: 'scan'
  }));
  const merged = lan.touch(Object.assign({}, firstInfo, {
    ip: '198.51.100.12',
    addresses: ['198.51.100.12', '198.51.100.13'],
    username: 'SameName',
    source: 'manual'
  }));
  assert.equal(merged, first);
  assert.equal(lan.getContacts().length, 1);
  assert.equal(merged.source, 'manual');
  assert.deepEqual(merged.addresses, [
    '198.51.100.10', '198.51.100.11', '198.51.100.12', '198.51.100.13'
  ]);

  lan.touch(Object.assign({}, secondIdentity.publicInfo(), {
    ip: '198.51.100.20',
    addresses: ['198.51.100.20'],
    username: 'SameName',
    controlPort: 25001,
    dataPort: 25002,
    source: 'scan'
  }));
  assert.equal(lan.getContacts().length, 2, '同名但 fingerprint 不同不得归并');

  lan.saveContacts();
  const devices = JSON.parse(fs.readFileSync(path.join(lan.dataDir, 'devices.json'), 'utf8'));
  assert.equal(devices.length, 2);
  assert.ok(devices.every(item => item.protocol === PROTOCOL_VERSION));
  assert.deepEqual(devices.find(item => item.fingerprint === firstIdentity.fingerprint).addresses, merged.addresses);
  assert.equal(JSON.parse(fs.readFileSync(legacyPath, 'utf8'))[0].username, 'Legacy');

  lan.removeContact('198.51.100.13');
  assert.equal(lan.resolveContact(firstIdentity.fingerprint), null);
  assert.ok(lan.resolveContact(secondIdentity.fingerprint), '删除一个指纹不得影响其他设备');
  const tombstones = JSON.parse(fs.readFileSync(lan.deletedContactsFile, 'utf8'));
  assert.equal(tombstones.length, 1);
  assert.equal(tombstones[0].fingerprint, firstIdentity.fingerprint);
  assert.equal(lan.touch(Object.assign({}, firstInfo, {
    ip: '198.51.100.14', addresses: ['198.51.100.14']
  })), null, '同一 fingerprint 的新地址不得绕过墓碑');

  /* This reload is also a regression assertion: valid devices.json entries must
     be usable after restart, while the legacy contacts.json remains ignored. */
  const afterDelete = new LanIM({ dataDir, getStack: () => 'v4' });
  t.after(() => stopInstances([afterDelete]));
  assert.equal(afterDelete.getContacts().length, 1, '重启只恢复 devices.json 中协议 2 联系人');
  assert.equal(afterDelete.touch(Object.assign({}, firstInfo, {
    ip: '198.51.100.15', addresses: ['198.51.100.15']
  })), null, '墓碑重启后仍按 fingerprint 生效');
});

test('重启时按已验证指纹合并重复联系人并规范化持久化记录', t => {
  const root = tempRoot(t, 'persisted-duplicates');
  const dataDir = path.join(root, 'local');
  const devicesPath = path.join(dataDir, 'lan-im', 'devices.json');
  fs.mkdirSync(path.dirname(devicesPath), { recursive: true });
  const firstIdentity = new DeviceIdentity(path.join(root, 'peer-1'));
  const secondIdentity = new DeviceIdentity(path.join(root, 'peer-2'));
  const record = (identity, extra) => Object.assign({
    protocol: PROTOCOL_VERSION,
    ip: '198.51.100.10',
    addresses: ['198.51.100.10'],
    username: 'duplicate-peer',
    source: 'scan',
    starred: false,
    trusted: false,
    group: '',
    avatar: '',
    peerAvatar: ''
  }, identity.publicInfo(), extra || {});
  fs.writeFileSync(devicesPath, JSON.stringify([
    record(firstIdentity, {
      addresses: ['198.51.100.10', '198.51.100.11'],
      username: 'old-name', controlPort: 25001, dataPort: 25002, caps: 1,
      lastSeen: 1000, starred: true, trusted: false, group: 'old-group', avatar: 'preset:1'
    }),
    record(firstIdentity, {
      ip: '198.51.100.12', addresses: ['198.51.100.12', '198.51.100.13'],
      username: 'new-name', controlPort: 25011, dataPort: 25012, caps: 3,
      lastSeen: 3000, source: 'manual', trusted: false, peerAvatar: 'preset:2'
    }),
    record(firstIdentity, { lastSeen: 2000, source: 'scan', trusted: true }),
    record(secondIdentity, {
      ip: '198.51.100.10', addresses: ['198.51.100.10'],
      username: 'duplicate-peer', lastSeen: 4000
    }),
    record(firstIdentity, { signPublicJwk: null })
  ], null, 2));

  const lan = new LanIM({ dataDir, getStack: () => 'v4' });
  t.after(() => stopInstances([lan]));
  assert.equal(lan.contactsCoalesced, true);
  assert.equal(lan.getState().contacts, 2);
  assert.equal(lan.getContacts().length, 2);
  const merged = lan.resolveContact(firstIdentity.fingerprint);
  const distinct = lan.resolveContact(secondIdentity.fingerprint);
  assert.ok(merged && distinct);
  assert.notEqual(merged, distinct);
  assert.deepEqual(merged.addresses, ['198.51.100.10', '198.51.100.11', '198.51.100.12', '198.51.100.13']);
  assert.equal(merged.username, 'old-name');
  assert.equal(merged.source, 'manual');
  assert.equal(merged.lastSeen, 3000);
  assert.equal(merged.controlPort, 25011);
  assert.equal(merged.dataPort, 25012);
  assert.equal(merged.caps, 3);
  assert.equal(merged.starred, true);
  assert.equal(merged.group, 'old-group');
  assert.equal(merged.avatar, 'preset:1');
  assert.equal(merged.peerAvatar, 'preset:2');
  assert.equal(merged.trusted, false, '旧记录中的 trusted=true 不得撤销后续不信任');

  const stored = JSON.parse(fs.readFileSync(devicesPath, 'utf8'));
  assert.equal(stored.length, 2, '启动时应立即写回去重后的 devices.json');
  assert.equal(stored.filter(item => item.fingerprint === firstIdentity.fingerprint).length, 1);
  assert.equal(stored.filter(item => item.fingerprint === secondIdentity.fingerprint).length, 1);

  const reloaded = new LanIM({ dataDir, getStack: () => 'v4' });
  t.after(() => stopInstances([reloaded]));
  assert.equal(reloaded.contactsCoalesced, false);
  assert.equal(reloaded.getState().contacts, 2);
  assert.deepEqual(reloaded.resolveContact(firstIdentity.fingerprint).addresses, merged.addresses);
  const touched = reloaded.touch(Object.assign({}, firstIdentity.publicInfo(), {
    ip: '198.51.100.14', addresses: ['198.51.100.14', '198.51.100.15'], skipFlush: true
  }));
  assert.equal(touched.deviceId, firstIdentity.fingerprint);
  assert.equal(reloaded.getContacts().length, 2, '另一网卡地址应更新唯一联系人而非新增重复项');
  assert.ok(touched.addresses.includes('198.51.100.14'));
  assert.ok(touched.addresses.includes('198.51.100.15'));
});

test('两台真实实例收发文本，MSG 与 MSG_ACK 均经签名控制通道', async t => {
  const { a, b } = await startPair(t, 'chat');
  await linkPair(a, b);
  const sent = [];
  const acknowledged = [];
  captureSignedControls(a, ['MSG'], sent);
  captureSignedControls(b, ['MSG_ACK'], acknowledged);

  const incoming = waitEvent(b, 'message', message => message.content === 'protocol-two-text');
  const result = await a.sendMessage(LOOPBACK, 'protocol-two-text', 'text');
  const message = await incoming;

  assert.equal(result.queued, false, result.error);
  assert.equal(result.message.status, 'sent');
  assert.equal(result.message.attempts, 1);
  assert.equal(message.content, 'protocol-two-text');
  assert.equal(message.msgType, 'text');
  assert.equal(message.from_user, a.getConfig().username);
  assert.equal(message.status, 'received');
  assert.equal(sent.length, 1);
  assert.equal(acknowledged.length, 1);
  assertSignedControl(sent[0], a.identity);
  assertSignedControl(acknowledged[0], b.identity);
  assert.equal(sent[0].id, acknowledged[0].id);
  assert.equal(acknowledged[0].status, 'received');
  assert.ok(a.getMessages(LOOPBACK).some(item => item.id === sent[0].id && item.status === 'sent'));
  assert.ok(b.getMessages(LOOPBACK).some(item => item.id === sent[0].id && item.direction === 'incoming'));
});

test('自动多网卡模式按实际 TCP 源地址签名，不误报来源不一致', async t => {
  const { a, b } = await startPair(t, 'socket-source');
  await linkPair(a, b);
  const security = [];
  b.on('security', event => security.push(event));
  const sent = [];
  const acknowledged = [];
  captureSignedControls(a, ['MSG'], sent);
  captureSignedControls(b, ['MSG_ACK'], acknowledged);
  const originalWire = a.toWire.bind(a);
  a.toWire = message => Object.assign({}, originalWire(message), {
    from_ip: '203.0.113.199',
    addresses: ['203.0.113.199']
  });

  const incoming = waitEvent(b, 'message', message => message.content === 'socket-source-is-authoritative');
  const result = await a.sendMessage(LOOPBACK, 'socket-source-is-authoritative', 'text');
  assert.equal(result.queued, false, result.error);
  await incoming;
  assert.equal(sent.length, 1);
  assert.equal(acknowledged.length, 1);
  assert.equal(sent[0].from_ip, LOOPBACK);
  assert.equal(acknowledged[0].from_ip, LOOPBACK);
  assertSignedControl(sent[0], a.identity);
  assertSignedControl(acknowledged[0], b.identity);
  assert.equal(b.securityCounts['bad-source'] || 0, 0);
  assert.equal(security.some(event => event.kind === 'bad-source'), false);
});

test('同一 IP 的两个设备指纹分别路由文本、反向消息、群聊与重启历史', async t => {
  const root = tempRoot(t, 'same-ip-identities');
  const bases = [];
  for (let i = 0; i < 3; i += 1) bases.push(await freeBase(bases));
  let sender;
  let peerB;
  let peerC;
  for (const [index, name] of ['a', 'b', 'c'].entries()) {
    const instance = await makeLan(t, root, name);
    instance.config.port = bases[index];
    instance.saveConfig();
    const started = await instance.start();
    assert.equal(started.ok, true, started.error);
    if (index === 0) sender = instance;
    else if (index === 1) peerB = instance;
    else peerC = instance;
  }
  t.after(() => stopInstances([sender, peerB, peerC]));
  for (const peer of [peerB, peerC]) {
    await sendObservedDatagram(peer, sender, peer.protectControl(loopbackEnvelope(peer, 'HELLO')));
  }
  const addedB = await sender.addContactByIP(LOOPBACK, { controlPort: peerB.controlPort });
  const addedC = await sender.addContactByIP(LOOPBACK, { controlPort: peerC.controlPort });
  assert.equal(addedB.ok, true, addedB.error);
  assert.equal(addedC.ok, true, addedC.error);
  assert.equal(addedB.contact.ip, addedC.contact.ip);
  assert.notEqual(addedB.contact.fingerprint, addedC.contact.fingerprint);
  await waitFor(() => peerB.resolveContact(sender.identity.fingerprint) && peerC.resolveContact(sender.identity.fingerprint),
    '两个同 IP 设备均发现发送端');

  const incomingB = waitEvent(peerB, 'message', message => message.content === 'only-for-B');
  const incomingC = waitEvent(peerC, 'message', message => message.content === 'only-for-C');
  const sentB = await sender.sendMessage(peerB.identity.fingerprint, 'only-for-B', 'text');
  const sentC = await sender.sendMessage(peerC.identity.fingerprint, 'only-for-C', 'text');
  assert.equal(sentB.queued, false, sentB.error);
  assert.equal(sentC.queued, false, sentC.error);
  assert.equal((await incomingB).deviceId, sender.identity.fingerprint);
  assert.equal((await incomingC).deviceId, sender.identity.fingerprint);
  await delay(100);
  assert.deepEqual(peerB.getMessages(LOOPBACK).map(item => item.content), ['only-for-B']);
  assert.deepEqual(peerC.getMessages(LOOPBACK).map(item => item.content), ['only-for-C']);
  assert.deepEqual(sender.getMessages(peerB.identity.fingerprint).map(item => item.content), ['only-for-B']);
  assert.deepEqual(sender.getMessages(peerC.identity.fingerprint).map(item => item.content), ['only-for-C']);

  const reverseB = waitEvent(sender, 'message', message => message.content === 'reverse-from-B');
  const reverseC = waitEvent(sender, 'message', message => message.content === 'reverse-from-C');
  await peerB.sendMessage(sender.identity.fingerprint, 'reverse-from-B', 'text');
  await peerC.sendMessage(sender.identity.fingerprint, 'reverse-from-C', 'text');
  await Promise.all([reverseB, reverseC]);
  await waitFor(() => sender.getMessages(peerB.identity.fingerprint).some(item => item.content === 'reverse-from-B') &&
    sender.getMessages(peerC.identity.fingerprint).some(item => item.content === 'reverse-from-C'), '反向消息按发送指纹归档');
  assert.equal(sender.getMessages(peerB.identity.fingerprint).some(item => item.content === 'reverse-from-C'), false);
  assert.equal(sender.getMessages(peerC.identity.fingerprint).some(item => item.content === 'reverse-from-B'), false);

  const group = sender.createGroup('同 IP 双身份讨论', [peerB.identity.fingerprint, peerC.identity.fingerprint]);
  const groupB = waitEvent(peerB, 'group-message', message => message.content === 'group-to-both');
  const groupC = waitEvent(peerC, 'group-message', message => message.content === 'group-to-both');
  const groupResult = await sender.sendGroupMessage(group.group.id, 'group-to-both', 'text');
  assert.equal(groupResult.results.every(item => item.ok), true, JSON.stringify(groupResult));
  await Promise.all([groupB, groupC]);

  await sender.stop();
  const restored = new LanIM({ dataDir: path.join(root, 'a'), getStack: () => 'v4' });
  t.after(() => stopInstances([restored]));
  assert.equal(restored.getContacts().length, 2);
  assert.deepEqual(restored.getMessages(peerB.identity.fingerprint).map(item => item.content),
    ['only-for-B', 'reverse-from-B']);
  assert.deepEqual(restored.getMessages(peerC.identity.fingerprint).map(item => item.content),
    ['only-for-C', 'reverse-from-C']);
  assert.equal(restored.getGroupMessages(group.group.id).length, 1);
});

test('静默 TCP 对端写入后关闭不算送达，无匹配 MSG_ACK 必须留队', async t => {
  const root = tempRoot(t, 'silent-ack');
  const sender = await makeLan(t, root, 'sender');
  const base = await freeBase();
  sender.config.port = base;
  sender.saveConfig();
  const silentPort = await freeTcpPort();
  const sockets = new Set();
  const silent = net.createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.once('data', () => socket.end());
    socket.on('error', () => {});
  });
  await new Promise((resolve, reject) => {
    silent.once('error', reject);
    silent.listen(silentPort, LOOPBACK, resolve);
  });
  t.after(async () => {
    await stopInstances([sender]);
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => silent.close(resolve));
  });
  assert.equal((await sender.start()).ok, true);
  const peer = new DeviceIdentity(path.join(root, 'silent-peer'));
  sender.touch(Object.assign({}, peer.publicInfo(), {
    ip: LOOPBACK,
    addresses: [LOOPBACK],
    username: 'SilentPeer',
    controlPort: silentPort,
    dataPort: base + 2
  }));

  const result = await sender.sendMessage(LOOPBACK, 'requires-application-ack');
  assert.equal(result.queued, true);
  assert.equal(result.message.status, 'queued');
  assert.equal(result.message.attempts, 1);
  assert.match(result.error, /ACK/);
  assert.equal(sender.pendingCount(LOOPBACK), 1);
});

test('sendFile/acceptFile 完成协议 2 offer/accept/data/finalize，校验 SHA-256 与加密帧', async t => {
  const { root, a, b } = await startPair(t, 'file');
  assert.equal((await a.updateConfig({ bindIP: LOOPBACK })).restarted, true);
  assert.equal((await b.updateConfig({ bindIP: LOOPBACK })).restarted, true);
  await linkPair(a, b);
  const marker = Buffer.from('NETDECK_V2_FILE_PLAINTEXT_MARKER');
  const plaintext = Buffer.concat([marker, crypto.randomBytes(CHUNK_SIZE * 2 + 913)]);
  const sourcePath = path.join(root, 'protocol-two.bin');
  const targetPath = path.join(root, 'received', 'protocol-two.bin');
  fs.writeFileSync(sourcePath, plaintext);

  const wire = [];
  const originalConnect = a.transferManager._connect.bind(a.transferManager);
  a.transferManager._connect = async task => {
    const socket = await originalConnect(task);
    assert.equal(socket.localAddress, LOOPBACK, '文件数据连接必须使用固定网卡源地址');
    const originalWrite = socket.write.bind(socket);
    socket.write = (chunk, ...args) => {
      wire.push(Buffer.from(chunk));
      return originalWrite(chunk, ...args);
    };
    return socket;
  };

  const offered = waitEvent(b, 'file-request');
  const summary = await a.sendFile(LOOPBACK, sourcePath);
  const request = await offered;
  assert.equal(summary.protocol, PROTOCOL_VERSION);
  assert.equal(summary.transferId, request.transferId);
  assert.equal(request.protocol, PROTOCOL_VERSION);
  assert.equal(request.senderFingerprint, a.identity.fingerprint);
  assert.equal(request.fileCount, 1);
  assert.equal(request.fileSize, plaintext.length);
  assert.equal(request.files[0].sha256, sha256(plaintext));
  assert.equal(request.files[0].sha256.includes('md5'), false);

  const aDone = waitEvent(a, 'file-complete', value => value.transferId === summary.transferId, 20000);
  const bDone = waitEvent(b, 'file-complete', value => value.transferId === summary.transferId, 20000);
  const accepted = await b.acceptFile(summary.transferId, targetPath);
  assert.equal(accepted.ok, true);
  const [sentDone, receivedDone] = await Promise.all([aDone, bDone]);
  assert.equal(sentDone.direction, 'send');
  assert.equal(receivedDone.direction, 'receive');
  assert.equal(sentDone.verified, true);
  assert.equal(receivedDone.verified, true);
  assert.equal(receivedDone.savedPath, targetPath);
  assert.deepEqual(fs.readFileSync(targetPath), plaintext);
  assert.equal(sha256(fs.readFileSync(targetPath)), request.files[0].sha256);
  assert.equal(a.transferManager.get(summary.transferId).status, 'complete');
  assert.equal(b.transferManager.get(summary.transferId).status, 'complete');

  const senderRecordPath = path.join(a.dataDir, 'transfers-v2', summary.transferId, 'record.json');
  const receiverRecordPath = path.join(b.dataDir, 'transfers-v2', summary.transferId, 'record.json');
  const senderRecord = JSON.parse(fs.readFileSync(senderRecordPath, 'utf8'));
  const receiverRecord = JSON.parse(fs.readFileSync(receiverRecordPath, 'utf8'));
  assert.equal(senderRecord.ephemeralPrivateJwk.crv, 'X25519');
  assert.equal(receiverRecord.ephemeralPrivateJwk, null);
  assert.equal(senderRecord.receiverFingerprint, b.identity.fingerprint);
  assert.equal(receiverRecord.senderFingerprint, a.identity.fingerprint);

  const captured = Buffer.concat(wire);
  assert.equal(captured.includes(marker), false, '数据帧不得出现明文内容');
  assert.equal(captured.includes(Buffer.from('protocol-two.bin')), false, '数据帧不得出现明文文件名');
  const frames = parseOutgoingFrames(captured);
  const open = frames.find(frame => frame.header.type === 'OPEN');
  const data = frames.find(frame => frame.header.type === 'DATA');
  const finalize = frames.find(frame => frame.header.type === 'FINALIZE');
  assert.ok(open && data && finalize, '应真实经过 OPEN、DATA、FINALIZE');
  assert.equal(open.header.protocol, PROTOCOL_VERSION);
  assert.equal(open.header.ephemeralPublicJwk.crv, 'X25519');
  assert.equal(open.payload.length, 0, '仅 OPEN 握手帧可为明文');

  const context = 'netdeck-lan-v2|' + summary.transferId + '|' + senderRecord.manifestHash + '|' +
    a.identity.fingerprint + '|' + b.identity.fingerprint;
  const key = b.identity.deriveExchangeKey(open.header.ephemeralPublicJwk, context);
  const decrypted = openFrameCiphertext(
    key,
    data.header,
    data.payload.subarray(0, 12),
    data.payload.subarray(12)
  );
  assert.deepEqual(decrypted, plaintext.subarray(data.header.offset, data.header.offset + data.header.length));
});

test('可信联系人按指纹自动接收，取消信任后恢复人工确认', async t => {
  const { root, a, b } = await startPair(t, 'trusted-file');
  await linkPair(a, b);
  const receiveDir = path.join(root, 'auto-received');
  await b.updateConfig({ receiveDir });
  const trusted = await b.setContactTrusted(a.identity.fingerprint, true);
  assert.equal(trusted.contact.trusted, true);
  const contactsFile = path.join(b.dataDir, 'devices.json');
  assert.equal(JSON.parse(fs.readFileSync(contactsFile, 'utf8'))[0].trusted, true);

  const sourcePath = path.join(root, 'trusted.bin');
  const plaintext = crypto.randomBytes(CHUNK_SIZE + 77);
  fs.writeFileSync(sourcePath, plaintext);
  let prompts = 0;
  b.on('file-request', () => { prompts += 1; });
  const aDone = waitEvent(a, 'file-complete', () => true, 20000);
  const bDone = waitEvent(b, 'file-complete', () => true, 20000);
  const summary = await a.sendFile(LOOPBACK, sourcePath);
  const [sentDone, receivedDone] = await Promise.all([aDone, bDone]);
  assert.equal(sentDone.status, 'complete');
  assert.equal(receivedDone.status, 'complete');
  assert.equal(prompts, 0, '可信设备不应弹出人工接收请求');
  assert.equal(receivedDone.savedPath, path.join(receiveDir, 'trusted.bin'));
  assert.deepEqual(fs.readFileSync(receivedDone.savedPath), plaintext);

  await b.setContactTrusted(a.identity.fingerprint, false);
  const secondSource = path.join(root, 'confirm-required.bin');
  fs.writeFileSync(secondSource, 'manual confirmation required');
  const offered = waitEvent(b, 'file-request');
  const second = await a.sendFile(LOOPBACK, secondSource);
  const request = await offered;
  assert.equal(request.transferId, second.transferId);
  assert.equal(b.transferManager.get(second.transferId).status, 'asked');
  b.rejectFile(second.transferId);
  assert.equal(prompts, 1);
  assert.equal(JSON.parse(fs.readFileSync(contactsFile, 'utf8'))[0].trusted, false);
});

test('服务 stop/start 重新绑定原端口区段并保留设备指纹', async t => {
  const { a, b } = await startPair(t, 'restart');
  await linkPair(a, b);
  const fingerprint = a.identity.fingerprint;
  const base = a.getPort();

  assert.equal((await a.stop()).ok, true);
  assert.equal(a.getState().running, false);
  assert.equal(await tcpConnects(a.controlPort), false);
  assert.equal(await tcpConnects(a.dataPort), false);

  const restarted = await a.start();
  assert.equal(restarted.ok, true, restarted.error);
  assert.equal(restarted.already, undefined);
  assert.equal(a.getState().running, true);
  assert.equal(a.getPort(), base);
  assert.equal(a.controlPort, base + 1);
  assert.equal(a.dataPort, base + 2);
  assert.equal(a.identity.fingerprint, fingerprint);
  assert.equal(await tcpConnects(a.controlPort), true);
  assert.equal(await tcpConnects(a.dataPort), true);
  assert.equal((await a.probeControl(LOOPBACK, b.controlPort)).ok, true);
});

test('接收端暂停/继续经真实 V2 控制通道恢复发送端并完成续传', async t => {
  const { root, a, b } = await startPair(t, 'pause-resume');
  await linkPair(a, b);
  const plaintext = crypto.randomBytes(CHUNK_SIZE * 12 + 33);
  const sourcePath = path.join(root, 'pause-resume.bin');
  const targetPath = path.join(root, 'received', 'pause-resume.bin');
  fs.writeFileSync(sourcePath, plaintext);

  const offered = waitEvent(b, 'file-request');
  const summary = await a.sendFile(LOOPBACK, sourcePath);
  const request = await offered;
  let pauseRequested = false;
  b.on('file-progress', value => {
    if (pauseRequested || value.transferId !== summary.transferId || value.transferred < CHUNK_SIZE) return;
    pauseRequested = true;
    b.pauseTransfer(summary.transferId);
  });

  const aDone = waitEvent(a, 'file-complete', value => value.transferId === summary.transferId, 20000);
  const bDone = waitEvent(b, 'file-complete', value => value.transferId === summary.transferId, 20000);
  const accepted = await b.acceptFile(summary.transferId, targetPath);
  await waitFor(() => b.transferManager.get(summary.transferId).status === 'paused', '接收端进入 paused');
  await waitFor(
    () => a.transferManager.get(summary.transferId).status === 'paused',
    'FILE_PAUSE_V2 经真实控制通道暂停发送端'
  );
  const pausedA = a.transferManager.get(summary.transferId);
  const pausedB = b.transferManager.get(summary.transferId);
  assert.equal(pauseRequested, true);
  assert.equal(a.transferManager.transfers.get(summary.transferId).pauseSource, 'peer');
  assert.ok(pausedA.transferred > 0 && pausedA.transferred < plaintext.length);
  assert.ok(pausedB.transferred > 0 && pausedB.transferred < plaintext.length);
  assert.equal(fs.existsSync(accepted.savePath), false, '暂停时不得发布最终文件');

  assert.equal(b.resumeTransfer(summary.transferId).ok, true);
  const [sentDone, receivedDone] = await Promise.all([aDone, bDone]);
  assert.equal(sentDone.verified, true);
  assert.equal(receivedDone.verified, true);
  assert.equal(a.transferManager.get(summary.transferId).status, 'complete');
  assert.equal(b.transferManager.get(summary.transferId).status, 'complete');
  assert.deepEqual(fs.readFileSync(targetPath), plaintext);
});

test('发送请求未获确认时重试同一 offer，而不是错误启动数据连接', async t => {
  const { root, a, b } = await startPair(t, 'retry-offer');
  await linkPair(a, b);
  const plaintext = crypto.randomBytes(CHUNK_SIZE + 17);
  const sourcePath = path.join(root, 'retry-offer.bin');
  const targetPath = path.join(root, 'received', 'retry-offer.bin');
  fs.writeFileSync(sourcePath, plaintext);

  const originalSendControl = a.sendControl.bind(a);
  let dropFirstRequest = true;
  a.sendControl = (contact, message, timeout) => {
    if (dropFirstRequest && message.type === 'FILE_REQ_V2') {
      dropFirstRequest = false;
      return Promise.resolve(false);
    }
    return originalSendControl(contact, message, timeout);
  };
  await assert.rejects(a.sendFile(LOOPBACK, sourcePath), /未获确认/);
  const asked = a.listTransfers().find(item => item.direction === 'send' && item.status === 'asked');
  assert.ok(asked, '失败的发送请求必须保留为 asked');
  assert.equal(b.listTransfers().length, 0);

  const offered = waitEvent(b, 'file-request');
  const retried = await a.retryTransfer(asked.transferId);
  assert.equal(retried.ok, true);
  const request = await offered;
  assert.equal(request.transferId, asked.transferId);
  const aDone = waitEvent(a, 'file-complete', value => value.transferId === asked.transferId, 20000);
  const bDone = waitEvent(b, 'file-complete', value => value.transferId === asked.transferId, 20000);
  await b.acceptFile(asked.transferId, targetPath);
  await Promise.all([aDone, bDone]);
  assert.deepEqual(fs.readFileSync(targetPath), plaintext);
});

test('接收端 retry 与 cancel 通知真实发送端，不依赖旧 FILE_REQ/FILE_ACCEPT 流', async t => {
  const { root, a, b } = await startPair(t, 'retry-cancel');
  await linkPair(a, b);

  const retryBody = crypto.randomBytes(CHUNK_SIZE * 6 + 19);
  const retrySource = path.join(root, 'retry.bin');
  const retryTarget = path.join(root, 'received', 'retry.bin');
  fs.writeFileSync(retrySource, retryBody);
  const retryOffered = waitEvent(b, 'file-request');
  const retrySummary = await a.sendFile(LOOPBACK, retrySource);
  await retryOffered;
  let retryPauseRequested = false;
  b.on('file-progress', value => {
    if (retryPauseRequested || value.transferId !== retrySummary.transferId || value.transferred < CHUNK_SIZE) return;
    retryPauseRequested = true;
    b.pauseTransfer(retrySummary.transferId);
  });
  const retryADone = waitEvent(a, 'file-complete', value => value.transferId === retrySummary.transferId, 20000);
  const retryBDone = waitEvent(b, 'file-complete', value => value.transferId === retrySummary.transferId, 20000);
  await b.acceptFile(retrySummary.transferId, retryTarget);
  await waitFor(() => a.transferManager.get(retrySummary.transferId).status === 'paused', '发送端被接收端暂停');
  assert.equal((await b.retryTransfer(retrySummary.transferId)).ok, true);
  await Promise.all([retryADone, retryBDone]);
  assert.deepEqual(fs.readFileSync(retryTarget), retryBody);
  assert.equal(a.transferManager.get(retrySummary.transferId).status, 'complete');
  assert.equal(b.transferManager.get(retrySummary.transferId).status, 'complete');

  const cancelSource = path.join(root, 'cancel.bin');
  fs.writeFileSync(cancelSource, Buffer.from('cancel-through-v2-control'));
  const cancelOffered = waitEvent(b, 'file-request');
  const cancelSummary = await a.sendFile(LOOPBACK, cancelSource);
  await cancelOffered;
  const remoteError = waitEvent(a, 'file-error', value => value.transferId === cancelSummary.transferId);
  assert.equal((await b.cancelTransfer(cancelSummary.transferId)).ok, true);
  const error = await remoteError;
  assert.match(error.error, /取消/);
  await waitFor(() => a.transferManager.get(cancelSummary.transferId).status === 'cancelled', 'FILE_CANCEL_V2 取消发送任务');
  assert.equal(b.transferManager.get(cancelSummary.transferId).status, 'cancelled');

  const backend = new Backend({ userData: path.join(root, 'cancel-backend') });
  backend.lanIM = b;
  const ipcResult = await backend.invoke('lanim.cancelTransfer', { transferId: cancelSummary.transferId });
  assert.equal(ipcResult.ok, true);
  assert.equal(ipcResult.data.ok, true);
  assert.doesNotThrow(() => structuredClone(ipcResult));
});

async function startTriple(t, label) {
  const root = tempRoot(t, label);
  const bases = [];
  for (let i = 0; i < 3; i += 1) bases.push(await freeBase(bases));
  const instances = [];
  for (let i = 0; i < 3; i += 1) {
    const instance = await makeLan(t, root, String.fromCharCode(97 + i));
    instance.config.port = bases[i];
    instance.saveConfig();
    instances.push(instance);
  }
  t.after(() => stopInstances(instances));
  for (const instance of instances) {
    const started = await instance.start();
    assert.equal(started.ok, true, started.error);
  }
  for (const sender of instances) {
    for (const receiver of instances) {
      if (sender === receiver) continue;
      const hello = sender.protectControl(loopbackEnvelope(sender, 'HELLO'));
      await sendObservedDatagram(sender, receiver, hello);
    }
  }
  const [a, b, c] = instances;
  for (const [target, alias] of [[b, '127.0.0.2'], [c, '127.0.0.3']]) {
    const added = await a.addContactByIP(LOOPBACK, { controlPort: target.controlPort });
    assert.equal(added.ok, true, added.error);
    const contact = a.resolveContact(target.identity.fingerprint);
    contact.ip = alias;
    contact.activeIP = alias;
    contact.addresses = [alias];
  }
  a.saveContacts();
  await waitFor(() => b.resolveContact(a.identity.fingerprint) && c.resolveContact(a.identity.fingerprint), '群成员发现发送端');
  return { root, a, b, c };
}

test('讨论组按指纹扇出、动态建群、拒绝外部注入并持久化投递状态', async t => {
  const { root, a, b, c } = await startTriple(t, 'groups');
  const created = a.createGroup('研发讨论', [b.identity.fingerprint, c.identity.fingerprint]);
  assert.equal(created.group.memberCount, 3);
  const received = { b: [], c: [] };
  const receiveCalls = { b: [], c: [] };
  for (const [key, instance] of [['b', b], ['c', c]]) {
    const originalReceive = instance.receiveMessage.bind(instance);
    instance.receiveMessage = message => {
      const result = originalReceive(message);
      receiveCalls[key].push({ type: message.type, groupId: message.groupId, fingerprint: message.fingerprint, members: message.groupMembers, msgType: message.msgType, content: message.content, result });
      return result;
    };
    instance.on('group-message', message => received[key].push(message));
  }
  const sent = await a.sendGroupMessage(created.group.id, '群消息 V2', 'text');
  assert.equal(sent.ok, true);
  assert.equal(sent.results.length, 2);
  assert.equal(sent.results.every(item => item.ok), true, JSON.stringify(sent.results));
  assert.equal(sent.message.deliveries.length, 2);
  assert.notEqual(sent.message.deliveries[0].messageId, sent.message.deliveries[1].messageId);
  await delay(100);
  assert.ok(received.b.length && received.c.length, JSON.stringify({ sent, receiveCalls, groupsB: b.getGroups(), groupsC: c.getGroups(), securityB: b.securityCounts, securityC: c.securityCounts }));
  const [receivedB, receivedC] = [received.b[0], received.c[0]];
  assert.equal(receivedB.content, '群消息 V2');
  assert.equal(receivedC.content, '群消息 V2');
  assert.equal(b.getGroups()[0].memberCount, 3);
  assert.equal(c.getGroups()[0].memberCount, 3);
  assert.equal(b.getGroupMessages(created.group.id).length, 1);

  const outsider = new LanIM({ dataDir: path.join(a.dataDir, 'outsider'), getStack: () => 'v4' });
  const outsiderMessage = outsider.envelope('MSG', {
    id: 'outsider-message', content: '不得注入', msgType: 'text',
    groupId: created.group.id, groupName: '研发讨论',
    groupMembers: [a.identity.fingerprint, b.identity.fingerprint, c.identity.fingerprint]
  });
  assert.equal(b.receiveGroupMessage(outsiderMessage), false);
  assert.equal(b.getGroupMessages(created.group.id).length, 1);

  const delivery = sent.message.deliveries[0];
  a.updateGroupDelivery({ groupId: created.group.id, id: delivery.messageId, status: 'sent', lastError: '' });
  let stored = a.collaboration.groupMessages[created.group.id][0];
  assert.equal(stored.deliveries[0].status, 'sent');
  const restored = new LanIM({ dataDir: path.join(root, 'a'), getStack: () => 'v4' });
  assert.equal(restored.getGroups()[0].id, created.group.id);
  stored = restored.collaboration.groupMessages[created.group.id][0];
  assert.equal(stored.deliveries.length, 2);
  assert.equal(stored.deliveries[0].status, 'sent');
});

test('文件群发为每名联系人创建独立可靠传输并计入最近文件', async t => {
  const { root, a, b, c } = await startTriple(t, 'file-fanout');
  const contactB = a.resolveContact(b.identity.fingerprint);
  const contactC = a.resolveContact(c.identity.fingerprint);
  b.setContactTrusted(a.identity.fingerprint, true);
  c.setContactTrusted(a.identity.fingerprint, true);
  const sourcePath = path.join(root, 'fanout.bin');
  const plaintext = crypto.randomBytes(CHUNK_SIZE + 31);
  fs.writeFileSync(sourcePath, plaintext);
  const bDone = waitEvent(b, 'file-complete', () => true, 20000);
  const cDone = waitEvent(c, 'file-complete', () => true, 20000);
  const result = await a.sendFiles([contactB.fingerprint, contactC.fingerprint, contactB.ip], [sourcePath, sourcePath]);
  assert.equal(result.total, 2);
  assert.equal(result.sent, 2);
  assert.equal(new Set(result.results.map(item => item.transferId)).size, 2);
  const [doneB, doneC] = await Promise.all([bDone, cDone]);
  assert.equal(doneB.verified, true);
  assert.equal(doneC.verified, true);
  assert.deepEqual(fs.readFileSync(doneB.savedPath || doneB.saveRoot), plaintext);
  assert.deepEqual(fs.readFileSync(doneC.savedPath || doneC.saveRoot), plaintext);
  const recent = a.getRecent(20);
  assert.equal(recent.filter(item => item.kind === 'file').length, 2);
  for (let i = 1; i < recent.length; i += 1) assert.ok(recent[i - 1].timestamp >= recent[i].timestamp);
});

test('手动端点并行诊断 UDP/TCP 并持久化成功和失败记录', async t => {
  const { root, a, b } = await startPair(t, 'endpoints');
  const saved = await b.saveEndpoint({ ip: LOOPBACK, port: a.getPort(), controlPort: a.controlPort, label: '跨网段 A' });
  assert.equal(saved.diagnosis.discovery.ok, true, saved.diagnosis.discovery.error);
  assert.equal(saved.diagnosis.control.ok, true, saved.diagnosis.control.error);
  assert.equal(saved.endpoint.fingerprint, a.identity.fingerprint);
  assert.equal(b.resolveContact(a.identity.fingerprint).source, 'manual');
  const failed = await b.saveEndpoint({ ip: LOOPBACK, port: a.getPort(), controlPort: a.dataPort, label: '错误端口' });
  assert.equal(failed.diagnosis.discovery.ok, true);
  assert.equal(failed.diagnosis.control.ok, false);
  assert.equal(failed.endpoint.reachable, false);
  assert.equal(b.getEndpoints().length, 2);
  const diagnostics = b.getDiscoveryDiagnostics();
  assert.equal(diagnostics.running, true);
  assert.ok(diagnostics.listeners.discovery);
  assert.ok(diagnostics.listeners.control);
  assert.ok(diagnostics.listeners.data);
  const restored = new LanIM({ dataDir: path.join(root, 'b'), getStack: () => 'v4' });
  assert.equal(restored.getEndpoints().length, 2);
  assert.equal(restored.getEndpoints()[0].label, '跨网段 A');
  assert.equal(restored.removeEndpoint(LOOPBACK, a.dataPort).ok, true);
  assert.equal(restored.getEndpoints().length, 1);
});

test('超级剪贴板默认关闭、显式确认、去重、过期并恢复开关', async t => {
  const { root, a, b: seededB } = await startPair(t, 'clipboard-pair');
  await seededB.stop();
  const writes = [];
  const baseB = await freeBase([a.getPort()]);
  let clipboardText = '原有剪贴板内容';
  const b = new LanIM({
    dataDir: path.join(root, 'b'), getStack: () => 'v4',
    readClipboard: async () => clipboardText,
    writeClipboard: async text => { clipboardText = text; writes.push(text); }
  });
  b.config.port = baseB;
  b.saveConfig();
  t.after(() => stopInstances([b]));
  const started = await b.start();
  assert.equal(started.ok, true, started.error);
  await linkPair(a, b);
  assert.equal(b.getClipboardState().enabled, false);
  assert.equal(await b.readSystemClipboard(), '原有剪贴板内容');
  const rejected = await a.sendClipboard(LOOPBACK, '未授权内容');
  assert.equal(rejected.ok, false);
  assert.equal(b.getClipboardState().pending.length, 0);

  b.setClipboardEnabled(true);
  const accepted = await a.sendClipboard(LOOPBACK, '用户确认后写入');
  assert.equal(accepted.ok, true, accepted.error);
  const pending = b.getClipboardState().pending[0];
  assert.equal(pending.preview, '用户确认后写入');
  assert.equal(Object.hasOwn(pending, 'content'), false);
  assert.equal(writes.length, 0);
  const duplicate = a.envelope('MSG', {
    id: 'duplicate', content: '用户确认后写入', msgType: 'clipboard', clipboardId: pending.id
  });
  assert.equal(b.receiveClipboard(duplicate), true);
  assert.equal(b.getClipboardState().pending.length, 1);
  assert.equal((await b.acceptClipboard(pending.id)).length, '用户确认后写入'.length);
  assert.deepEqual(writes, ['用户确认后写入']);
  assert.equal(await b.readSystemClipboard(), '用户确认后写入');

  await a.sendClipboard(LOOPBACK, '拒绝内容');
  const rejectedPending = b.getClipboardState().pending[0];
  assert.equal(b.rejectClipboard(rejectedPending.id).ok, true);
  assert.equal(writes.length, 1);
  await a.sendClipboard(LOOPBACK, '过期内容');
  const expired = b.getClipboardState().pending[0];
  b.pendingClipboard.get(expired.id).expiresAt = Date.now() - 1;
  assert.equal(b.getClipboardState().pending.length, 0);
  await assert.rejects(() => b.acceptClipboard(expired.id), /不存在或已过期/);
  assert.equal(b.getClipboardState().enabled, true, '停止前开关应保持启用');
  await b.stop();
  assert.equal(b.getClipboardState().enabled, true, '停止不应改变剪贴板开关');
  const persisted = b.unseal(fs.readFileSync(b.collaborationFile, 'utf8'));
  assert.match(persisted, /"clipboardEnabled":true/, '协同文件应保存启用状态');
  const restored = new LanIM({ dataDir: path.join(root, 'b'), getStack: () => 'v4' });
  assert.equal(restored.getClipboardState().enabled, true, JSON.stringify(restored.collaboration));
});

test('手动端点诊断拒绝 UDP 与 TCP 返回不同设备身份', async t => {
  const { root, a, b } = await startPair(t, 'endpoint-identity');
  const target = await makeLan(t, root, 'endpoint-target');
  const diagnosis = await target.diagnoseEndpoint(LOOPBACK, a.getPort(), b.controlPort);
  assert.equal(diagnosis.discovery.ok, true);
  assert.equal(diagnosis.control.ok, true);
  assert.equal(diagnosis.ok, false);
  assert.equal(diagnosis.identityMismatch, true);
  assert.match(diagnosis.error, /身份/);
  await assert.rejects(target.saveEndpoint({ ip: LOOPBACK, port: a.getPort(), controlPort: b.controlPort }), /身份/);
});

test('手动 UDP 探测只接受匹配 scanToken 且来自目标地址的签名应答', async t => {
  const root = tempRoot(t, 'probe-token');
  const rogue = await makeLan(t, root, 'rogue');
  const target = await makeLan(t, root, 'target');
  const responder = await makeLan(t, root, 'responder');
  const base = await freeBase();
  responder.config.port = base;
  responder.saveConfig();
  t.after(() => stopInstances([target, responder]));
  assert.equal((await target.start()).ok, true);
  assert.equal((await responder.start()).ok, true);

  const socket = dgram.createSocket('udp4');
  t.after(() => new Promise(resolve => socket.close(resolve)));
  socket.on('message', (raw, rinfo) => {
    const reply = rogue.protectControl(rogue.envelope('HELLO', {
      from_ip: LOOPBACK,
      addresses: [LOOPBACK],
      scanToken: 'not-the-request-token'
    }));
    socket.send(Buffer.from(JSON.stringify(reply)), rinfo.port, rinfo.address);
  });
  await new Promise(resolve => socket.bind(0, LOOPBACK, resolve));
  const port = socket.address().port;
  const rejected = await target.probeDiscovery(LOOPBACK, port, 150);
  assert.equal(rejected.ok, false);

  const accepted = await target.probeDiscovery(LOOPBACK, responder.getPort(), 1500);
  assert.equal(accepted.ok, true);
  assert.match(accepted.reply.scanToken, /^[a-f0-9]{32}$/);
});

test('文件控制信令必须来自该传输的对端指纹', async t => {
  const { root, a, b } = await startPair(t, 'control-peer');
  await linkPair(a, b);
  const attacker = await makeLan(t, root, 'attacker');
  const source = path.join(root, 'control-peer.bin');
  fs.writeFileSync(source, 'control-peer');
  const prepared = await a.transferManager.createSend({
    contact: a.resolveContact(b.identity.fingerprint),
    filePath: source
  });
  const fakeSocket = { end() {} };
  const attack = attacker.protectControl(attacker.envelope('FILE_CANCEL_V2', {
    from_ip: LOOPBACK,
    addresses: [LOOPBACK],
    transferId: prepared.transferId
  }));
  await a.handleControlMessage(fakeSocket, attack, LOOPBACK);
  assert.equal(a.transferManager.get(prepared.transferId).status, 'asked');
  await a.transferManager.cancel(prepared.transferId);
});

test('重复文件请求不能省略指纹借可信联系人自动接收', async t => {
  const { root, a, b } = await startPair(t, 'trusted-duplicate');
  await linkPair(a, b);
  await b.setContactTrusted(a.identity.fingerprint, true);
  const attacker = await makeLan(t, root, 'attacker');
  const source = path.join(root, 'trusted-duplicate.bin');
  fs.writeFileSync(source, 'trusted-duplicate');
  const prepared = await a.transferManager.createSend({
    contact: a.resolveContact(b.identity.fingerprint),
    filePath: source
  });
  const offer = {
    ...prepared.offer,
    ...a.identity.publicInfo(),
    from_ip: LOOPBACK,
    addresses: [LOOPBACK],
    from_user: 'sender',
    controlPort: a.controlPort,
    dataPort: a.dataPort
  };
  await b.transferManager.receiveOffer(offer);
  const attack = attacker.envelope('FILE_REQ_V2', { ...offer, controlPort: 1 });
  delete attack.fingerprint;
  delete attack.sig;
  attack.sig = attacker.identity.sign(attack);
  await b.handleControlMessage({ end() {} }, attack, LOOPBACK);
  assert.equal(b.transferManager.get(prepared.transferId).status, 'asked');
  await b.transferManager.cancel(prepared.transferId);
});

test('已删除讨论组不能由旧成员重建，已删除联系人不能注入群消息', async t => {
  const root = tempRoot(t, 'group-tombstone');
  const a = await makeLan(t, root, 'a');
  const b = await makeLan(t, root, 'b');
  const groupId = 'deleted-group';
  a.collaboration.groups.push({
    id: groupId, name: '已删除群', members: [a.identity.fingerprint, b.identity.fingerprint],
    createdAt: Date.now(), updatedAt: Date.now(), unread: 0
  });
  a.collaboration.groupMessages[groupId] = [];
  a.saveCollaboration();
  a.deleteGroup(groupId);
  const message = {
    ...b.envelope('MSG', {
      id: 'group-after-delete', from_ip: LOOPBACK, addresses: [LOOPBACK],
      groupId, groupName: '已删除群', groupMembers: [a.identity.fingerprint, b.identity.fingerprint],
      content: '不应重建', msgType: 'text'
    })
  };
  assert.equal(a.receiveGroupMessage(message), false);
  assert.equal(a.getGroups().length, 0);

  const restored = await makeLan(t, root, 'a');
  assert.equal(restored.receiveGroupMessage({ ...message, id: 'group-after-restart' }), false);
  restored.deletedContacts = [{ fingerprint: b.identity.fingerprint, deletedAt: Date.now() }];
  assert.equal(restored.receiveGroupMessage({
    ...message,
    id: 'deleted-contact',
    groupId: 'another-group'
  }), false);
  assert.equal(restored.getGroups().length, 0);
});

test('自动发现联系人受单 IP 与全局上限约束，批量更新合并写盘', async t => {
  const root = tempRoot(t, 'contact-limits');
  const lan = await makeLan(t, root, 'local');
  t.after(() => lan.stop());
  let writes = 0;
  lan.saveContacts = () => { writes += 1; return true; };
  const peer = (index, ip) => {
    const identity = new DeviceIdentity(path.join(root, 'peer-' + index));
    return { ...identity.publicInfo(), ip, username: 'peer-' + index, source: 'discovery' };
  };
  for (let i = 0; i < 17; i += 1) lan.touch(peer(i, '203.0.113.10'));
  assert.equal(lan.contacts.length, 16);
  assert.equal(writes, 0);
  await delay(550);
  assert.equal(writes, 1);

  lan.contacts = Array.from({ length: 512 }, (_, i) => ({
    source: 'discovery', ip: '10.' + Math.floor(i / 250) + '.' + (i % 250) + '.1', addresses: []
  }));
  assert.equal(lan.touch(peer(100, '10.200.0.1')), null);
  assert.equal(lan.contacts.length, 512);
  assert.ok(lan.touch({ ...peer(101, '10.200.0.2'), source: 'manual' }));
  assert.equal(lan.contacts.length, 513);
});

test('联系人换网后仍复用同一设备：主地址跟随新地址，旧地址保留且重启不产生重复', async t => {
  const root = tempRoot(t, 'peer-moved');
  const lan = await makeLan(t, root, 'local');
  t.after(() => lan.stop());
  const peer = new DeviceIdentity(path.join(root, 'moved-peer'));
  const card = extra => Object.assign({}, peer.publicInfo(), { username: 'moved-peer', source: 'scan' }, extra);

  assert.ok(lan.touch(card({ ip: '198.51.100.20', addresses: ['198.51.100.20'] })));
  assert.equal(lan.contacts.length, 1);
  assert.equal(lan.getContacts()[0].ip, '198.51.100.20');

  const moved = lan.touch(card({ ip: '198.51.100.30', addresses: ['198.51.100.30'] }));
  assert.equal(lan.contacts.length, 1, '换网后不得再新增一个同名联系人');
  assert.equal(moved.fingerprint, peer.fingerprint);
  assert.equal(moved.ip, '198.51.100.30', '名片不再广播旧地址时主地址要跟着换');
  assert.equal(moved.previousIP, '198.51.100.20');
  assert.deepEqual(moved.addresses.slice().sort(), ['198.51.100.20', '198.51.100.30'], '旧地址要留在候选地址里以备回切');
  assert.equal(moved.reachable, null, '换地址后不得沿用旧地址的连通性结论');
  assert.equal(moved.activeIP, '', '换地址后必须丢弃旧的活动地址');

  /* 多网卡设备同时广播两个地址时，主地址不能被来回改写。 */
  const multi = lan.touch(card({ ip: '198.51.100.40', addresses: ['198.51.100.40', '198.51.100.30'] }));
  assert.equal(multi.ip, '198.51.100.30', '当前主地址仍在广播列表里就保持不变');
  assert.equal(lan.touch(card({ ip: '198.51.100.30', addresses: ['198.51.100.30', '198.51.100.40'] })).ip, '198.51.100.30');
  assert.equal(lan.contacts.length, 1);

  /* 扫描路径同样按指纹合并：重复扫描不能产出第二个联系人。 */
  const scanned = lan.touch(card({ ip: '198.51.100.50', addresses: ['198.51.100.50'], source: 'scan' }));
  assert.equal(scanned.fingerprint, peer.fingerprint);
  assert.equal(lan.contacts.length, 1);
  assert.equal(lan.getContacts()[0].ip, '198.51.100.50');

  lan.saveContacts();
  /* LanIM 会在传入目录下面再建 lan-im 子目录，重开实例要传同一个 base。 */
  const reloaded = new LanIM({ dataDir: path.join(root, 'local'), getStack: () => 'v4' });
  t.after(() => reloaded.stop());
  assert.equal(reloaded.contacts.length, 1, '重启后仍然是同一个联系人');
  assert.equal(reloaded.resolveContact('198.51.100.20'), reloaded.resolveContact(peer.fingerprint), '旧地址仍可解析到同一联系人');
  assert.equal(reloaded.getContacts()[0].ip, '198.51.100.50');
  assert.equal(reloaded.getContacts()[0].previousIP, '198.51.100.30');
});

test('联系人备注只写本机、不受名片改名影响，批量删除按指纹写墓碑', async t => {
  const root = tempRoot(t, 'contact-remark');
  const lan = await makeLan(t, root, 'local');
  t.after(() => lan.stop());
  const identities = [1, 2, 3].map(index => new DeviceIdentity(path.join(root, 'batch-peer-' + index)));
  const add = (identity, ip) => lan.touch(Object.assign({}, identity.publicInfo(), {
    ip, addresses: [ip], username: 'raw-name-' + ip.slice(-2), source: 'discovery'
  }));
  for (let i = 0; i < identities.length; i += 1) add(identities[i], '192.0.2.' + (100 + i));
  assert.equal(lan.contacts.length, 3);

  assert.equal(lan.setContactRemark('192.0.2.100', '  机房跳板机  ').contact.remark, '机房跳板机', '备注要修剪空白');
  assert.equal(lan.getContacts().find(item => item.ip === '192.0.2.100').displayName, '机房跳板机');
  assert.throws(() => lan.setContactRemark('192.0.2.100', 'x'.repeat(40)), /不能超过/);
  assert.throws(() => lan.setContactRemark('192.0.2.999', '无此人'), /联系人不存在/);

  /* 对端改名与再次扫描都不能覆盖本机备注。 */
  lan.touch(Object.assign({}, identities[0].publicInfo(), {
    ip: '192.0.2.100', addresses: ['192.0.2.100'], username: 'renamed-by-peer', source: 'scan'
  }));
  assert.equal(lan.resolveContact(identities[0].fingerprint).remark, '机房跳板机');
  assert.equal(lan.resolveContact(identities[0].fingerprint).username, 'renamed-by-peer');

  lan.saveContacts();
  /* LanIM 会在传入目录下面再建 lan-im 子目录，重开实例要传同一个 base。 */
  const reloaded = new LanIM({ dataDir: path.join(root, 'local'), getStack: () => 'v4' });
  t.after(() => reloaded.stop());
  assert.equal(reloaded.resolveContact(identities[0].fingerprint).remark, '机房跳板机', '备注必须随 devices.json 持久化');

  /* 批量删除：一个已消失的目标不能让整批失败。 */
  const batch = reloaded.removeContacts([identities[1].fingerprint, '192.0.2.102', '192.0.2.99']);
  assert.equal(batch.removed.length, 2);
  assert.deepEqual(batch.failed.map(item => item.target), ['192.0.2.99']);
  assert.equal(reloaded.contacts.length, 1);
  assert.equal(reloaded.resolveContact(identities[1].fingerprint), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(reloaded.dataDir, 'deleted-devices.json'), 'utf8')).length, 2);

  /* 墓碑按指纹生效：换地址重新广播也不会回来，清空备注后也不影响其余联系人。 */
  assert.equal(reloaded.touch(Object.assign({}, identities[1].publicInfo(), {
    ip: '198.51.100.77', addresses: ['198.51.100.77'], source: 'scan'
  })), null, '已删除设备的指纹墓碑必须继续拦截');
  assert.equal(reloaded.contacts.length, 1);
  assert.equal(reloaded.getContacts()[0].remark, '机房跳板机');

  assert.equal(reloaded.removeContacts([]).removed.length, 0, '空选择是空操作，不是错误');
  const missed = reloaded.removeContacts(['192.0.2.200', '192.0.2.201']);
  assert.equal(missed.removed.length, 0);
  assert.deepEqual(missed.failed.map(item => item.target), ['192.0.2.200', '192.0.2.201']);
  assert.equal(reloaded.contacts.length, 1, '全都不存在时不能误删现存联系人');
});

test('文件传完后两端会话各留一条传输记录，记录不入队且能跨重启恢复', async t => {
  const { root, a, b } = await startPair(t, 'transfer-note');
  assert.equal((await a.updateConfig({ bindIP: LOOPBACK })).restarted, true);
  assert.equal((await b.updateConfig({ bindIP: LOOPBACK })).restarted, true);
  await linkPair(a, b);
  const plaintext = Buffer.concat([Buffer.from('NETDECK_TRANSFER_NOTE'), crypto.randomBytes(4096)]);
  const sourcePath = path.join(root, 'note.bin');
  fs.writeFileSync(sourcePath, plaintext);

  const offered = waitEvent(b, 'file-request');
  const summary = await a.sendFile(LOOPBACK, sourcePath);
  const request = await offered;
  /* 进行中不得写会话记录：聊天气泡只回答“成没成”。 */
  assert.equal(a.getMessages(b.identity.fingerprint).some(item => item.msgType === 'transfer'), false);

  const aDone = waitEvent(a, 'file-complete', value => value.transferId === summary.transferId, 20000);
  const bDone = waitEvent(b, 'file-complete', value => value.transferId === summary.transferId, 20000);
  const targetPath = path.join(root, 'received', 'note.bin');
  await b.acceptFile(summary.transferId, targetPath);
  const [sentDone, receivedDone] = await Promise.all([aDone, bDone]);
  assert.equal(sentDone.status, 'complete');
  assert.equal(receivedDone.status, 'complete');

  const senderNote = await waitFor(() => (a.getMessages(b.identity.fingerprint) || [])
    .find(item => item.msgType === 'transfer'), 'A 会话出现传输记录');
  assert.equal(senderNote.id, 'transfer:' + summary.transferId);
  assert.equal(senderNote.direction, 'outgoing');
  assert.equal(senderNote.status, 'sent', '本机记录不能是 queued，否则会被 flushQueue 再发一次');
  assert.equal(senderNote.transfer.transferId, summary.transferId);
  assert.equal(senderNote.transfer.direction, 'send');
  assert.equal(senderNote.transfer.status, 'complete');
  assert.equal(senderNote.transfer.fileName, 'note.bin');
  assert.equal(senderNote.transfer.totalSize, plaintext.length);
  assert.equal(senderNote.transfer.sourcePath, sourcePath);
  assert.ok(senderNote.content.includes('note.bin'));

  const receiverNote = await waitFor(() => (b.getMessages(a.identity.fingerprint) || [])
    .find(item => item.msgType === 'transfer'), 'B 会话出现传输记录');
  assert.equal(receiverNote.direction, 'incoming');
  assert.equal(receiverNote.transfer.direction, 'receive');
  assert.equal(receiverNote.transfer.savedPath, targetPath);
  assert.equal(b.getMessages(a.identity.fingerprint).filter(item => item.msgType === 'transfer').length, 1,
    '同一次传输在会话里只应有一条记录');
  assert.equal(b.getMessages(a.identity.fingerprint).some(item => item.direction === 'incoming' && item.msgType === 'text'), false,
    '传输记录不得被当成对端文本消息投递');

  assert.equal(a.getMessages(b.identity.fingerprint).filter(item => item.status === 'queued').length, 0);
  assert.equal(a.getState().pending, 0);

  a.saveMessages();
  a.saveContacts();
  const reloaded = new LanIM({ dataDir: path.join(root, 'a'), getStack: () => 'v4' });
  t.after(() => reloaded.stop());
  const restored = reloaded.getMessages(b.identity.fingerprint).find(item => item.msgType === 'transfer');
  assert.ok(restored, '重启后会话记录必须还在');
  assert.equal(restored.transfer.transferId, summary.transferId);
  assert.equal(restored.transfer.fileName, 'note.bin');
  assert.equal(restored.transfer.status, 'complete');
  assert.equal(restored.transfer.sourcePath, sourcePath);
  assert.equal(restored.content.includes('note.bin'), true);
});
