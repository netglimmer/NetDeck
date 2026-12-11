'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  redactText, OpsStore, EventCenter, SessionService
} = require('../../netdeck/desktop/real/ops.js');
const {
  DiagnosisRunner, ipFamily, selectRoute, selectAdapter, gatewayFor, buildConclusions
} = require('../../netdeck/desktop/real/diagnosis.js');
const { Backend } = require('../../netdeck/desktop/real/backend.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-ops-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('redactText hides credentials and key material but preserves network data', () => {
  const input = 'https://alice:pass@example.com/path?token=abc&api_key=xyz ' +
    'Authorization: Bearer abc.def password="two words" community=public --pwd cli-secret ' +
    '-----BEGIN PRIVATE KEY-----\nsecret-body\n-----END PRIVATE KEY-----\n' +
    'ping 192.0.2.10:443 fd00::1/128 aa:bb:cc:dd:ee:ff';
  const output = redactText(input);
  assert.match(output, /192\.0\.2\.10:443 fd00::1\/128 aa:bb:cc:dd:ee:ff/);
  for (const secret of ['alice:pass', 'token=abc', 'api_key=xyz', 'Bearer abc.def', 'two words', 'community=public', 'cli-secret', 'secret-body']) {
    assert.equal(output.includes(secret), false, secret);
  }
  assert.match(output, /\[REDACTED\]/);
  assert.match(output, /\[REDACTED_PRIVATE_KEY\]/);
  assert.equal(redactText(null), null);
});

test('OpsStore recovers from corruption and applies age/count retention with atomic saves', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sidecar.json');
  fs.writeFileSync(file, '{broken');
  const errors = [];
  const store = new OpsStore(dir, 'sidecar.json', { maxItems: 2, maxAgeMs: 1000, onError: error => errors.push(error) });
  assert.deepEqual(store.all(), []);
  assert.equal(errors.length, 1);
  store.add({ id: 'old', createdAt: new Date(Date.now() - 5000).toISOString() });
  store.add({ id: 'a', createdAt: new Date().toISOString() });
  store.add({ id: 'b', createdAt: new Date().toISOString() });
  assert.deepEqual(store.all().map(item => item.id), ['b', 'a']);
  assert.equal(store.update('a', { value: 2 }).value, 2);
  assert.equal(store.remove('missing'), false);
  assert.equal(store.remove('b'), true);
  const reloaded = new OpsStore(dir, 'sidecar.json', { maxItems: 2 });
  assert.deepEqual(reloaded.all().map(item => item.id), ['a']);
  assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.tmp')), false);
});

test('EventCenter filters noise, aggregates/cooldowns, silences and resolves', t => {
  const dir = tempDir(t);
  const emitted = [];
  const store = new OpsStore(dir, 'events.json');
  const center = new EventCenter({ store, emit: event => emitted.push(event) });
  assert.equal(center.observe('capture.packets', { target: '192.0.2.1' }), null);
  assert.equal(center.observe('telemetry', {}), null);
  assert.equal(center.observe('send.progress', {}), null);
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const event = center.observe('ping.failed', { target: '192.0.2.1', code: 'TIMEOUT', password: 'not-stored' }, start);
  assert.equal(event.count, 1);
  assert.equal(event.fingerprint, 'ping|ping.failed|192.0.2.1|TIMEOUT');
  const duplicate = center.observe('ping.failed', { target: '192.0.2.1', code: 'TIMEOUT' }, start + 1000);
  assert.equal(duplicate.count, 2);
  assert.equal(emitted.length, 1, 'cooldown suppresses duplicate notification');
  center.silence(event.id, start + 120000, start);
  center.observe('ping.failed', { target: '192.0.2.1', code: 'TIMEOUT' }, start + 61000);
  assert.equal(emitted.length, 1, 'silence suppresses notification');
  center.observe('ping.failed', { target: '192.0.2.1', code: 'TIMEOUT' }, start + 121000);
  assert.equal(emitted.length, 2);
  const resolved = center.observe('ping.failed', { target: '192.0.2.1', ok: true }, start + 122000);
  assert.equal(resolved.status, 'resolved');
  assert.equal(center.get(event.id).status, 'resolved');
  assert.equal(center.ack(event.id, start + 123000).status, 'resolved');
  assert.equal(center.resolve('missing'), null);
  assert.equal(JSON.parse(center.export()).events.length, 1);
});

test('EventCenter uses threshold rules and emits recovered events on restart', t => {
  const dir = tempDir(t);
  const store = new OpsStore(dir, 'events.json');
  const first = new EventCenter({ store, emit: () => {} });
  assert.equal(first.observe('ping.state', { target: '192.0.2.2', ok: false }, 1000), null);
  assert.equal(first.observe('ping.state', { target: '192.0.2.2', ok: false }, 2000), null);
  const event = first.observe('ping.state', { target: '192.0.2.2', ok: false }, 3000);
  assert.equal(event.count, 3);
  const recovered = [];
  new EventCenter({ store, emit: item => recovered.push(item) });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, event.id);
  assert.equal(recovered[0].status, 'resolved');
  assert.equal(recovered[0].notification, 'resolved');
  const rulesStore = new OpsStore(dir, 'rules.json');
  const configured = new EventCenter({ store, rulesStore });
  configured.rules({ 'ping.failed': { threshold: 2, severity: 'critical', condition: 'failure' } });
  const restarted = new EventCenter({ store, rulesStore: new OpsStore(dir, 'rules.json') });
  assert.deepEqual(restarted.rules(), configured.rules());
});

test('EventCenter persists enabled state, cooldown and silence duration', t => {
  const dir = tempDir(t);
  const emitted = [];
  const store = new OpsStore(dir, 'events.json');
  const rulesStore = new OpsStore(dir, 'rules.json');
  const center = new EventCenter({ store, rulesStore, emit: event => emitted.push(event) });
  center.rules({ 'ping.failed': { enabled: true, threshold: 1, severity: 'critical', condition: 'failure', cooldownMs: 10000, silenceMs: 20000 } });
  center.observe('ping.failed', { target: '192.0.2.10' }, 1000);
  center.observe('ping.failed', { target: '192.0.2.10' }, 5000);
  assert.equal(emitted.length, 1);
  center.observe('ping.failed', { target: '192.0.2.10' }, 21000);
  assert.equal(emitted.length, 2);
  const restarted = new EventCenter({ store, rulesStore: new OpsStore(dir, 'rules.json') });
  assert.equal(restarted.rules()['ping.failed'].silenceMs, 20000);
  restarted.rules({ 'ping.failed': { enabled: false, threshold: 1, severity: 'warning', condition: 'failure' } });
  assert.equal(restarted.observe('ping.failed', { target: '192.0.2.11' }, 22000), null);
});

test('EventCenter links a session without overwriting an existing association', t => {
  const dir = tempDir(t);
  const center = new EventCenter({ store: new OpsStore(dir, 'events.json'), emit: () => {} });
  const event = center.observe('ping.failed', { target: '192.0.2.1' }, 1000);
  assert.equal(center.linkSession(event.id, 'ses-a').sessionId, 'ses-a');
  assert.equal(center.linkSession(event.id, 'ses-b').sessionId, 'ses-a');
  assert.equal(center.unlinkSession('ses-a'), 1);
  assert.equal(center.get(event.id).sessionId, '');
  assert.equal(center.linkSession(event.id, 'ses-b').sessionId, 'ses-b');
  assert.equal(center.linkSession('missing', 'ses-a'), null);
});

test('SessionService requires targets and repairs legacy host records without losing notes', t => {
  const dir = tempDir(t);
  const store = new OpsStore(dir, 'sessions.json');
  const service = new SessionService({ store });
  assert.throws(() => service.create({ title: 'Blank' }), error => error.code === 'VALIDATION');
  const legacyHost = service.create({ title: 'Legacy', host: 'router.example' });
  assert.equal(legacyHost.target, 'router.example');
  assert.equal(service.matchTarget('ROUTER.EXAMPLE').id, legacyHost.id);
  const blank = store.add({ _record: 'session', id: 'ses-blank', title: 'Old blank', target: '', notes: '保留备注', status: 'active' });
  assert.equal(service.update(blank.id, { notes: '更新备注' }).notes, '更新备注');
  assert.throws(() => service.update(blank.id, { target: '  ' }), error => error.code === 'VALIDATION');
  const repaired = service.update(blank.id, { target: ' 192.0.2.44 ' });
  assert.equal(repaired.target, '192.0.2.44');
  assert.equal(repaired.notes, '更新备注');
  assert.equal(service.matchTarget('192.0.2.44').id, blank.id);
  const oldHost = store.add({ _record: 'session', id: 'ses-old-host', title: 'Old host', host: 'legacy.example', status: 'active' });
  assert.equal(service.matchTarget('LEGACY.EXAMPLE').id, oldHost.id);
  assert.match(service.export(oldHost.id), /Target: legacy\.example/);
});

test('SessionService captures bounded redacted evidence, matches exactly and exports Markdown', t => {
  const dir = tempDir(t);
  const store = new OpsStore(dir, 'sessions.json', { maxItems: 100 });
  const service = new SessionService({ store });
  const session = service.create({ title: 'Office', target: 'router.example', sourceIp: '192.0.2.10', notes: 'token=session-secret' });
  assert.equal(service.get(session.id).notes.includes('session-secret'), false);
  assert.equal(service.matchTarget('router'), null);
  assert.equal(service.matchTarget('ROUTER.EXAMPLE').id, session.id);
  const second = service.create({ title: 'Ambiguous', target: 'router.example' });
  assert.equal(service.matchTarget('router.example'), null);
  service.close(second.id);
  const evidence = service.capture(session.id, 'ping', { ref: 'https://user:pass@example.com/report' }, {
    summary: 'password=result-secret', metrics: { rtt: 12, ignored: { raw: true } },
    rawPayload: 'raw-packet-data', credentials: 'do-not-save'
  });
  assert.equal(evidence.redacted, true);
  assert.equal(evidence.summary.includes('result-secret'), false);
  assert.equal(evidence.ref.includes('user:pass'), false);
  const persisted = fs.readFileSync(store.file, 'utf8');
  for (const forbidden of ['result-secret', 'raw-packet-data', 'do-not-save', 'user:pass']) {
    assert.equal(persisted.includes(forbidden), false, forbidden);
  }
  assert.equal(service.capture(null, 'ping', { target: 'router.example' }, { summary: 'matched' }).summary, 'matched');
  assert.equal(service.capture(null, 'ping', { target: 'unknown' }, {}), null);
  const markdown = service.export(session.id);
  assert.match(markdown, /# NetDeck session report/);
  assert.match(markdown, /Office/);
  assert.match(markdown, /rtt=12/);
  assert.equal(service.removeEvidence(session.id, evidence.id), true);
  assert.equal(service.removeEvidence(evidence.id), false);
  service.close(session.id);
  assert.equal(service.get(session.id).status, 'closed');
  assert.ok(service.get(session.id).endAt);
});

test('SessionService persists per-session TCPing ports and atomically deletes session evidence', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const service = new SessionService({ store: new OpsStore(dir, 'sessions.json') });
  const first = service.create({ title: 'First', target: '192.0.2.1' });
  const second = service.create({ title: 'Second', target: '192.0.2.2', diagnosisPort: 8443 });
  assert.equal(first.diagnosisPort, 443);
  assert.equal(second.diagnosisPort, 8443);
  assert.equal(service.update(first.id, { diagnosisPort: 9443 }).diagnosisPort, 9443);
  for (const port of [0, 65536, 80.5, 'invalid', '']) {
    assert.throws(() => service.update(first.id, { diagnosisPort: port }), error => error.code === 'VALIDATION');
  }
  service.attach(first.id, { kind: 'ping', summary: 'first' });
  service.attach(first.id, { kind: 'tcping', summary: 'second' });
  service.attach(second.id, { kind: 'note', summary: 'keep' });
  const reloaded = new SessionService({ store: new OpsStore(dir, 'sessions.json') });
  assert.equal(reloaded.get(first.id).diagnosisPort, 9443);
  assert.deepEqual(reloaded.delete(first.id), { id: first.id, removed: 3 });
  const afterDelete = new SessionService({ store: new OpsStore(dir, 'sessions.json') });
  assert.equal(afterDelete.get(first.id), null);
  assert.equal(afterDelete.get(second.id).diagnosisPort, 8443);
  assert.deepEqual(afterDelete.store.all().map(item => item.id), [afterDelete._evidence(second.id)[0].id, second.id]);
  assert.equal(afterDelete.delete(first.id), null);
  assert.match(afterDelete.export(second.id), /TCPing port: 8443/);
  assert.equal(fs.existsSync(file), true);
});

test('diagnosis route selection uses family, longest prefix, interface and metric', () => {
  const routes = [
    { family: 4, dest: '0.0.0.0', prefixLength: 0, ifIndex: 1, metric: 1 },
    { family: 4, dest: '10.2.0.0', prefixLength: 16, ifIndex: 2, metric: 50 },
    { family: 4, dest: '10.2.3.0', prefixLength: 24, ifIndex: 3, metric: 100 },
    { family: 4, dest: '10.2.3.0', prefixLength: 24, ifIndex: 3, metric: 20 },
    { family: 6, dest: 'fd00::', prefixLength: 8, ifIndex: 4, metric: 1 }
  ];
  assert.equal(selectRoute(routes, '10.2.3.4', '').metric, 20);
  assert.equal(selectRoute(routes, '10.2.4.4', '').ifIndex, 2);
  assert.equal(selectRoute(routes, 'fd00::1', '').ifIndex, 4);
  assert.equal(selectRoute(routes, '2001:db8::1', ''), null);
  assert.equal(ipFamily('fe80::1%12'), 6);
  const adapter = { id: 'guid-a', ifIndex: 3, ip: '10.2.3.10', ipv4: [{ ip: '10.2.3.10' }], ipv6: '—', gateways: [{ gateway: '10.2.3.1', metric: 10 }] };
  const snapshot = { adapters: [adapter], routes };
  assert.equal(selectAdapter(snapshot, '10.2.3.4', '', 'guid-a'), adapter);
  assert.equal(selectAdapter(snapshot, '10.2.3.4', '10.2.3.10', ''), adapter);
  assert.equal(gatewayFor(adapter, 4), '10.2.3.1');
  assert.equal(gatewayFor(adapter, 6), '');
});

test('DiagnosisRunner performs isolated read-only probes and persists structured redacted evidence', async t => {
  const dir = tempDir(t);
  const store = new OpsStore(dir, 'sessions.json');
  const service = new SessionService({ store });
  const session = service.create({ title: 'Router', target: '192.0.2.1', sourceIp: '192.0.2.10' });
  const calls = [];
  class FakeTcping {
    constructor(options) { calls.push(['tcping', options.port, options.source]); }
    async run() { return { received: 1, stats: { min: 3.2 }, rows: [], error: '' }; }
    stop() { return true; }
  }
  const snapshot = {
    time: '2026-11-27T00:00:00.000Z',
    adapters: [{ id: 'adapter-a', ifIndex: 3, name: 'Ethernet', ip: '192.0.2.10', ipv4: [{ ip: '192.0.2.10' }], ipv6: '—', gateways: [{ gateway: '192.0.2.254', metric: 1 }] }],
    bindings: [], routes: [{ family: 4, dest: '0.0.0.0', prefixLength: 0, ifIndex: 3, iface: 'Ethernet', gateway: '192.0.2.254', metric: 1, state: 'up' }]
  };
  const runner = new DiagnosisRunner({
    session, port: 443,
    snapshot: async () => snapshot,
    ping: async options => { calls.push(['ping', options.target, options.source]); return { ok: true, timeMs: 2, ttl: 64 }; },
    tcpingFactory: FakeTcping,
    attach: async evidence => service.attach(session.id, evidence)
  });
  const report = await runner.run();
  assert.equal(report.readOnly, true);
  assert.equal(report.level, 'ok');
  assert.equal(report.steps.length, 7);
  assert.deepEqual(calls, [['ping', '192.0.2.1', '192.0.2.10'], ['ping', '192.0.2.254', '192.0.2.10'], ['tcping', 443, '192.0.2.10']]);
  assert.equal(report.sourceIp, '192.0.2.10');
  const evidence = store.all().filter(item => item._record === 'evidence');
  assert.equal(evidence.length, 8);
  const diagnosis = evidence.find(item => item.kind === 'diagnosis');
  assert.equal(diagnosis.details.steps.length, 7);
  assert.match(service.export(session.id), /"conclusions"/);
  assert.match(service.export(session.id), /192\.0\.2\.1/);
});

test('DiagnosisRunner binds the selected adapter primary address to every probe', async () => {
  const calls = [];
  class FakeTcping {
    constructor(options) { calls.push(['tcping', options.source]); }
    async run() { return { received: 1, stats: { min: 1 }, rows: [], error: '' }; }
    stop() { return true; }
  }
  const runner = new DiagnosisRunner({
    session: { id: 'ses-adapter', target: '198.51.100.7', adapterId: 'adapter-a' }, port: 443,
    snapshot: async () => ({
      adapters: [{ id: 'adapter-a', ifIndex: 3, state: 'up', ip: '192.0.2.10',
        ipv4: [{ ip: '192.0.2.11' }, { ip: '192.0.2.10', primary: true }, { ip: '192.0.2.12', skipAsSource: true }],
        gateways: [{ gateway: '192.0.2.1', metric: 1 }] }],
      routes: [{ family: 4, dest: '0.0.0.0', prefixLength: 0, ifIndex: 3, metric: 1 }]
    }),
    ping: async options => { calls.push(['ping', options.source]); return { ok: true, timeMs: 1, ttl: 64 }; },
    tcpingFactory: FakeTcping
  });
  const report = await runner.run();
  assert.equal(report.sourceIp, '192.0.2.10');
  assert.deepEqual(calls, [['ping', '192.0.2.10'], ['ping', '192.0.2.10'], ['tcping', '192.0.2.10']]);
  assert.equal(report.steps.find(item => item.name === 'adapter').status, 'ok');
});

test('diagnosis rejects missing targets before probes and accepts legacy host records', async () => {
  let snapshots = 0;
  const backend = {
    sessionService: { get: () => ({ id: 'ses-blank', status: 'active', target: '' }) },
    diagnosisRuns: new Map()
  };
  await assert.rejects(Backend.prototype.diagnoseSession.call(backend, { sessionId: 'ses-blank' }), /请先设置排障目标/);
  assert.equal(backend.diagnosisRuns.size, 0);
  let runner;
  runner = new DiagnosisRunner({
    session: { id: 'ses-legacy', host: '192.0.2.55' }, port: 443,
    snapshot: async () => { snapshots += 1; runner.stop(); return { adapters: [], routes: [] }; },
    ping: async () => { throw new Error('probe should not run'); }
  });
  const report = await runner.run();
  assert.equal(report.target, '192.0.2.55');
  assert.equal(report.cancelled, true);
  assert.equal(snapshots, 1);
});

test('closed sessions allow explicit diagnosis with a persisted custom port', async t => {
  const dir = tempDir(t);
  const service = new SessionService({ store: new OpsStore(dir, 'sessions.json') });
  const session = service.close(service.create({ target: '127.0.0.1', diagnosisPort: 1 }).id);
  const backend = {
    sessionService: service,
    diagnosisRuns: new Map(),
    base: {
      adapters: [{ id: 'adapter-a', ifIndex: 3, ip: '127.0.0.1', ipv4: [{ ip: '127.0.0.1' }], gateways: [] }],
      routes: []
    },
    emitEvent: () => {}
  };
  const report = await Backend.prototype.diagnoseSession.call(backend, { sessionId: session.id });
  assert.equal(report.readOnly, true);
  assert.equal(report.port, 1);
  assert.equal(service.get(session.id).status, 'closed');
  assert.equal(service.matchTarget(session.target), null);
  const custom = await Backend.prototype.diagnoseSession.call(backend, { sessionId: session.id, port: 2 });
  assert.equal(custom.port, 2);
  assert.equal(service.get(session.id).diagnosisPort, 2);
  await assert.rejects(Backend.prototype.diagnoseSession.call(backend, { sessionId: session.id, port: 70000 }), /1–65535/);
});

test('deleting a session stops diagnosis and cascades evidence without stale event links', t => {
  const dir = tempDir(t);
  const service = new SessionService({ store: new OpsStore(dir, 'sessions.json') });
  const session = service.create({ target: '192.0.2.88' });
  const other = service.create({ target: '192.0.2.89' });
  service.attach(session.id, { kind: 'ping', summary: 'remove' });
  service.attach(other.id, { kind: 'note', summary: 'keep' });
  const center = new EventCenter({ store: new OpsStore(dir, 'events.json'), emit: () => {} });
  const event = center.linkSession(center.observe('ping.failed', { target: session.target }, 1000).id, session.id);
  let stopped = 0;
  const backend = {
    sessionService: service,
    eventCenter: center,
    diagnosisRuns: new Map([[session.id, { stop: () => { stopped += 1; return true; } }]]),
    emitEvent: () => {},
    cancelSessionDiagnosis: Backend.prototype.cancelSessionDiagnosis,
    deleteSession: Backend.prototype.deleteSession
  };
  const result = Backend.prototype.opsInvoke.call(backend, 'session.delete', { id: session.id });
  assert.deepEqual(result, { id: session.id, removed: 2 });
  assert.equal(stopped, 1);
  assert.equal(service.get(session.id), null);
  assert.equal(service.get(other.id).target, other.target);
  assert.equal(center.get(event.id).sessionId, '');
  assert.equal(center.linkSession(event.id, other.id).sessionId, other.id);
  assert.throws(() => Backend.prototype.opsInvoke.call(backend, 'session.delete', { id: session.id }), /不存在/);
});

test('diagnosis cancellation preserves partial evidence and does not start probes', async () => {
  let runner;
  let probes = 0;
  runner = new DiagnosisRunner({
    session: { id: 'ses-cancel', target: '192.0.2.20' }, port: 80,
    snapshot: async () => { runner.stop(); return { adapters: [{ id: 'a', ip: '192.0.2.10' }], routes: [] }; },
    ping: async () => { probes += 1; return { ok: true }; }
  });
  const report = await runner.run();
  assert.equal(report.cancelled, true);
  assert.equal(report.level, 'warning');
  assert.equal(probes, 0);
  assert.equal(runner.stop(), false);
});

test('diagnosis conclusions distinguish DNS, ICMP and TCP failures', () => {
  const healthy = buildConclusions([
    { name: 'target-ping', status: 'ok' }, { name: 'tcping', status: 'ok' }
  ], false);
  assert.equal(healthy.level, 'ok');
  const refused = buildConclusions([
    { name: 'target-ping', status: 'ok' },
    { name: 'tcping', status: 'failed', details: { error: '端口拒绝连接' } }
  ], false);
  assert.equal(refused.level, 'warning');
  assert.match(refused.recommendations[0], /服务已启动/);
  const dns = buildConclusions([{ name: 'dns', status: 'failed' }], false);
  assert.equal(dns.level, 'critical');
  assert.match(dns.recommendations[0], /DNS/);
});
