'use strict';
/* Verifies the cache-first startup contract with a stubbed slow system bridge:
   a cached snapshot must be returned immediately (well before the live read
   finishes), while a cold start without cache still waits for real data and is
   never labelled as cached. No Electron or Windows required. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Backend } = require('../../netdeck/desktop/real/backend.js');

const RAW = {
  time: new Date().toISOString(),
  adapters: [{
    id: 'eth0', guid: '{11111111-2222-3333-4444-555555555555}', ifIndex: 2,
    short: 'eth0', name: 'Ethernet Test', type: '以太网',
    ip: '192.168.82.37', mask: '255.255.255.128', gateway: '192.168.82.126',
    dns: '223.5.5.5', mac: 'AA-BB-CC-DD-EE-01', originalMac: 'AA-BB-CC-DD-EE-01',
    ipv6: '—', dhcp: false, speed: '1 Gbps', mtu: 1500, state: 'up',
    rxBytes: 1000, txBytes: 2000,
    ipv4: [{ ip: '192.168.82.37', mask: '255.255.255.128', prefixLength: 25, kind: '静态', primary: true }]
  }],
  bindings: [{ id: 'eth0', adapterId: 'eth0', ifIndex: 2, ip: '192.168.82.37', mask: '255.255.255.128', prefixLength: 25, kind: '静态', active: true, primary: true }],
  routes: [{ id: 'r1', dest: '0.0.0.0', mask: '0.0.0.0', prefixLength: 0, gateway: '192.168.82.126', iface: 'eth0', ifIndex: 2, metric: 25, type: '默认', state: 'up' }],
  neighbors: [],
  ports: [],
  counters: null,
  system: { hostname: 'test-host', user: 'tester', os: 'Windows 11', platform: 'win32', admin: true, npcap: true }
};

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + detail));
}

function fakeSystem(delayMs, raw) {
  return {
    request: async method => {
      if (method === 'snapshot') {
        await new Promise(resolve => setTimeout(resolve, delayMs));
        return JSON.parse(JSON.stringify(raw));
      }
      throw new Error('unexpected method ' + method);
    },
    close() { },
    describe() { return { powershell: 'stub', script: 'stub' }; }
  };
}

function makeBackend(dir, delayMs) {
  const backend = new Backend({ userData: dir, psDir: '/tmp', version: 'test', electronVersion: 'test' });
  backend.system = fakeSystem(delayMs, RAW);
  return backend;
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-boot-'));

  /* 1 · warm start: cache on disk, live bridge intentionally slow. */
  const warmDir = path.join(root, 'warm');
  fs.mkdirSync(warmDir, { recursive: true });
  const cachedAt = Date.now() - 60000;
  fs.writeFileSync(path.join(warmDir, 'snapshot-cache.json'), JSON.stringify({
    version: 1, runtime: process.platform === 'win32' ? 'win32' : 'linux', at: cachedAt, raw: RAW
  }));
  const warm = makeBackend(warmDir, 450);
  const started = Date.now();
  const snap = await warm.bootstrap();
  const elapsed = Date.now() - started;
  record('缓存快照在实时读取完成前返回', elapsed < 220, elapsed + 'ms');
  record('缓存快照标记 cached 而非 online', snap.cached === true && snap.engine.status === 'starting',
    'cached=' + snap.cached + ' status=' + snap.engine.status);
  record('缓存快照保留上次真实时间戳', Number(snap.snapshotAt) === cachedAt, String(snap.snapshotAt));
  record('缓存快照包含真实接口与地址',
    snap.adapters.length === 1 && snap.adapters[0].ip === '192.168.82.37' && snap.routes.length === 1,
    'adapters=' + snap.adapters.length + ' routes=' + snap.routes.length);

  const event = new Promise(resolve => {
    warm.on('event', payload => { if (payload && payload.type === 'snapshot') resolve(payload); });
  });
  const live = await Promise.race([event, new Promise(resolve => setTimeout(() => resolve(null), 2500))]);
  record('后台实时快照随后到达', !!live, live ? 'event=snapshot' : 'timeout');
  record('实时快照完成后引擎转为在线', warm.engineInfo().status === 'online' && warm.publicSnapshot().cached === false,
    'status=' + warm.engineInfo().status);

  /* 2 · cold start: no cache, must wait for the real read and must not claim cache. */
  const coldDir = path.join(root, 'cold');
  fs.mkdirSync(coldDir, { recursive: true });
  const cold = makeBackend(coldDir, 120);
  const coldStart = Date.now();
  const coldSnap = await cold.bootstrap();
  const coldElapsed = Date.now() - coldStart;
  record('无缓存时等待首次真实读取', coldElapsed >= 110, coldElapsed + 'ms');
  record('无缓存启动不使用 cached 标记', coldSnap.cached === false && coldSnap.engine.status === 'online',
    'cached=' + coldSnap.cached + ' status=' + coldSnap.engine.status);
  record('首次真实读取后写出快照缓存', fs.existsSync(path.join(coldDir, 'snapshot-cache.json')));

  await warm.dispose();
  await cold.dispose();
  fs.rmSync(root, { recursive: true, force: true });

  const failed = results.filter(r => !r.ok).length;
  console.log(failed ? 'BOOTSTRAP_RESULTS failed=' + failed : 'BOOTSTRAP_RESULTS failed=0');
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('BOOTSTRAP_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
