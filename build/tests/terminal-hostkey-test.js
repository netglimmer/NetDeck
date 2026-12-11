'use strict';
/* SSH known_hosts decision logic: first-use keys must wait for an explicit
   user verdict, and only the exact displayed fingerprint can be persisted.
   No network, no ssh2 handshake — the deferred verifier is driven directly. */

const path = require('node:path');
const { TerminalManager } = require(path.resolve(__dirname, '../../netdeck/desktop/real/terminal.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + detail : ''));
}

function makeManager(initial) {
  const saved = { knownHosts: initial || {} };
  const store = {
    get(key, fallback) { return Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] : fallback; },
    set(key, value) { saved[key] = value; }
  };
  const manager = new TerminalManager({ store, dataDir: '/tmp', psDir: '/tmp' });
  const session = { id: 'sess-test', host: '10.20.30.40', port: '22', gen: 1, status: 'connecting', lines: [] };
  manager.sessions.set(session.id, session);
  return { manager, session, saved };
}

/* ---------------- accept path ---------------- */
{
  const { manager, session, saved } = makeManager();
  let verdict = null;
  manager.requestHostDecision(session, '10.20.30.40:22', 'SHA256:firstKey', value => { verdict = value; });
  record('首次连接不立即放行', verdict === null);
  record('首次连接产生待确认状态', Boolean(session.pendingHostKey) && session.pendingHostKey.fingerprint === 'SHA256:firstKey');
  const result = manager.decideHostKey('sess-test', true);
  record('接受后异步放行', verdict === true);
  record('接受后写入 known_hosts', saved.knownHosts['10.20.30.40:22'] &&
    saved.knownHosts['10.20.30.40:22'].fingerprint === 'SHA256:firstKey');
  record('待确认状态被清除', !session.pendingHostKey);
  record('返回已记录主机列表', Array.isArray(result.knownHosts) && result.knownHosts.length === 1 &&
    result.knownHosts[0].host === '10.20.30.40' && result.knownHosts[0].port === 22);
}

/* ---------------- reject path ---------------- */
{
  const { manager, session, saved } = makeManager();
  let verdict = null;
  manager.requestHostDecision(session, '10.20.30.40:22', 'SHA256:secondKey', value => { verdict = value; });
  const result = manager.decideHostKey('sess-test', false);
  record('拒绝后异步阻止', verdict === false);
  record('拒绝后不写入 known_hosts', !saved.knownHosts['10.20.30.40:22']);
  record('拒绝结果保留指纹供日志说明', result.accepted === false && result.fingerprint === 'SHA256:secondKey');
}

/* ---------------- stale / duplicate decisions ---------------- */
{
  const { manager, session } = makeManager();
  manager.requestHostDecision(session, '10.20.30.40:22', 'SHA256:thirdKey', () => {});
  manager.decideHostKey('sess-test', true);
  let threw = false;
  try { manager.decideHostKey('sess-test', true); } catch { threw = true; }
  record('同一会话不能重复确认', threw);
  let unknownThrew = false;
  try { manager.decideHostKey('missing-session', true); } catch { unknownThrew = true; }
  record('未知会话拒绝确认', unknownThrew);
}

/* ---------------- legacy string entries + forget ---------------- */
{
  const { manager, saved } = makeManager({ '192.168.1.5:22': 'SHA256:legacy' });
  const list = manager.knownHostsList();
  record('兼容旧版字符串 known_hosts', list.length === 1 && list[0].fingerprint === 'SHA256:legacy');
  const removed = manager.forgetKnownHost('192.168.1.5:22');
  record('删除 known_hosts 条目', removed.ok && removed.total === 0 && !saved.knownHosts['192.168.1.5:22']);
  const missing = manager.forgetKnownHost('192.168.1.5:22');
  record('删除不存在条目返回失败而不是抛错', missing.ok === false && missing.removed === 0);
}

/* ---------------- persistence failure keeps the decision retryable ---------------- */
{
  const { manager, session, saved } = makeManager();
  let verdict = null;
  manager.requestHostDecision(session, '10.20.30.40:22', 'SHA256:retryKey', value => { verdict = value; });
  const originalSet = manager.store.set;
  manager.store.set = () => { throw new Error('disk full'); };
  let threw = false;
  try { manager.decideHostKey('sess-test', true); } catch (err) { threw = /保存失败/.test(err.message); }
  record('保存失败明确报错且不修改内存信任记录', threw && !manager.knownHosts['10.20.30.40:22']);
  record('保存失败保留原确认请求且不放行连接', verdict === null && session.pendingHostKey &&
    session.pendingHostKey.fingerprint === 'SHA256:retryKey');
  manager.store.set = originalSet;
  manager.decideHostKey('sess-test', true);
  record('恢复写盘后可重试并成功', verdict === true && saved.knownHosts['10.20.30.40:22']);
}

/* ---------------- teardown cancels pending prompt ---------------- */
{
  const { manager, session } = makeManager();
  let verdict = null;
  manager.requestHostDecision(session, '10.20.30.40:22', 'SHA256:fourthKey', value => { verdict = value; });
  manager.teardown(session);
  record('关闭会话时取消待确认并拒绝', verdict === false && !session.pendingHostKey);
}

console.log(`\n${failed ? 'FAILED' : 'OK'} ${total - failed}/${total} known_hosts checks`);
if (failed) process.exit(1);
