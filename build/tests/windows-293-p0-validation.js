'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { attachPage, connect } = require('./windows-cdp-client');

const VERSION = '2.9.3';
const LABEL = process.env.NETDECK_VALIDATION_LABEL || 'p0-readonly';
const OUT = '\\\\tsclient\\release';
const USER_DATA = path.resolve(process.env.NETDECK_VALIDATION_USER_DATA || path.join(process.env.TEMP || os.tmpdir(), `NetDeck-293-p0-${process.pid}-${Date.now().toString(36)}`));
const ISOLATION_MARKER = '.windows-293-p0-isolated.json';
const SIDECAR = 'ops-sessions.json';
const HISTORY_ID = 'ses_windows293_p0_empty_target';
const HISTORY_TITLE = 'Windows 2.9.3 P0 historical empty target';
const SESSION_TITLE = 'Windows 2.9.3 P0 read-only validation';
const NETWORK_MUTATION = /^(?:binding\.(?:add|addRange|apply|remove|clearManaged)|adapter\.(?:dns|wins|metric|netbios|suffix|primary|dhcp)|route\.(?:add|remove)|mac\.(?:apply|restore)|mapping\.(?:create|update|remove|toggle)|settings\.set)$/;
const results = [];
const details = { label: LABEL, userData: USER_DATA, readOnly: true, target: '127.0.0.1' };

function check(name, pass, detail) {
  const item = { name, pass: !!pass, detail: detail === undefined ? '' : detail };
  results.push(item);
  console.log((pass ? 'PASS ' : 'FAIL ') + name + (item.detail ? ' | ' + (typeof item.detail === 'string' ? item.detail : JSON.stringify(item.detail)) : ''));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function assertIsolatedUserData() {
  const tempRoot = path.resolve(process.env.TEMP || os.tmpdir());
  const parent = path.dirname(USER_DATA);
  const sameRoot = process.platform === 'win32'
    ? parent.toLowerCase() === tempRoot.toLowerCase()
    : parent === tempRoot;
  if (!path.isAbsolute(USER_DATA) || !sameRoot || !/^NetDeck-293-p0-[A-Za-z0-9_-]+$/i.test(path.basename(USER_DATA))) {
    throw new Error('refusing non-isolated USER_DATA: ' + USER_DATA);
  }
}

/* Run with ELECTRON_RUN_AS_NODE=1 before the GUI starts. This reproduces the
   real OpsStore { version: 1, items: [...] } sidecar, including _record, while
   session.create/session.update correctly reject an empty target. */
function seedHistoricalEmptyTarget() {
  assertIsolatedUserData();
  fs.mkdirSync(USER_DATA, { recursive: true });
  if (!fs.lstatSync(USER_DATA).isDirectory() || fs.lstatSync(USER_DATA).isSymbolicLink()) {
    throw new Error('isolated USER_DATA must be a real directory');
  }
  if (fs.readdirSync(USER_DATA).length) throw new Error('refusing to seed a non-empty USER_DATA');
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(USER_DATA, ISOLATION_MARKER), JSON.stringify({ version: 1, purpose: 'windows-293-p0-readonly', createdAt: at }, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  const record = {
    _record: 'session', id: HISTORY_ID, title: HISTORY_TITLE, target: '',
    sourceIp: '', adapterId: '', startAt: at, endAt: null, status: 'active',
    notes: 'Historical sidecar fixture: target was never set.', createdAt: at
  };
  fs.writeFileSync(path.join(USER_DATA, SIDECAR), JSON.stringify({ version: 1, items: [record] }, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  const loaded = JSON.parse(fs.readFileSync(path.join(USER_DATA, SIDECAR), 'utf8'));
  const item = loaded && Array.isArray(loaded.items) && loaded.items.find(entry => entry.id === HISTORY_ID);
  if (!item || item._record !== 'session' || String(item.target || '').trim()) throw new Error('historical sidecar fixture verification failed');
  console.log('WINDOWS_293_P0_HISTORY_SEEDED userData=' + USER_DATA);
}

function verifySeededUserData() {
  assertIsolatedUserData();
  const marker = JSON.parse(fs.readFileSync(path.join(USER_DATA, ISOLATION_MARKER), 'utf8'));
  const sidecar = JSON.parse(fs.readFileSync(path.join(USER_DATA, SIDECAR), 'utf8'));
  const seeded = sidecar && sidecar.version === 1 && Array.isArray(sidecar.items) && sidecar.items.find(item => item && item.id === HISTORY_ID && item._record === 'session');
  if (!marker || marker.purpose !== 'windows-293-p0-readonly' || !seeded) throw new Error('isolated historical sidecar was not seeded before renderer launch');
  return { marker, sidecar: SIDECAR, historicalId: HISTORY_ID };
}

async function main() {
  details.seed = verifySeededUserData();
  check('isolated historical sidecar was seeded before renderer launch', true, details.seed);

  const target = await attachPage(9293, 'index.html');
  details.target = target.url;
  let client = null;
  let mutationBreakpoint = '';
  const exceptions = [];
  client = await connect(target.webSocketDebuggerUrl);
  client.on(data => {
    if (data.method === 'Runtime.exceptionThrown') exceptions.push(data.params.exceptionDetails || {});
  });
  await client.send('Runtime.enable');
  const evaluate = async expression => {
    const response = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (response.exceptionDetails) {
      const value = response.exceptionDetails.exception && response.exceptionDetails.exception.description;
      throw new Error(value || JSON.stringify(response.exceptionDetails));
    }
    return response.result.value;
  };
  await evaluate(`window.__p0NetworkMutations = []; true`);
  const auditReadyDeadline = Date.now() + 30000;
  while (!(await evaluate(`!!(window.ipopReal && window.IPOP && window.Pages)`)) && Date.now() < auditReadyDeadline) await sleep(200);
  if (!(await evaluate(`!!(window.ipopReal && window.IPOP && window.Pages)`))) throw new Error('renderer was not ready for the read-only RPC audit');
  await client.send('Debugger.enable');
  const breakpoint = await client.send('Debugger.setBreakpointByUrl', {
    urlRegex: '.*/js/app\\.js$', lineNumber: 748,
    condition: "typeof method === 'string' && /^(?:binding\\.(?:add|addRange|apply|remove|clearManaged)|adapter\\.(?:dns|wins|metric|netbios|suffix|primary|dhcp)|route\\.(?:add|remove)|mac\\.(?:apply|restore)|mapping\\.(?:create|update|remove|toggle)|settings\\.set)$/.test(method) ? (window.__p0NetworkMutations.push(method), false) : false"
  });
  mutationBreakpoint = breakpoint.breakpointId;
  if (!mutationBreakpoint || !Array.isArray(breakpoint.locations) || !breakpoint.locations.length) throw new Error('read-only RPC audit breakpoint was not resolved in app.js');
  const call = async (method, params) => {
    if (NETWORK_MUTATION.test(method)) throw new Error('read-only validator refused network mutation: ' + method);
    const value = await evaluate(`window.ipopReal.invoke(${JSON.stringify(method)}, ${JSON.stringify(params || {})})`);
    if (!value || value.ok !== true) throw new Error(method + ': ' + JSON.stringify(value));
    return value.data;
  };
  const capture = async name => {
    const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(OUT, `windows-293-p0-${name}.png`), Buffer.from(shot.data, 'base64'));
  };
  const waitFor = async (expression, timeout = 30000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return true;
      await sleep(100);
    }
    return false;
  };
  const openPage = async id => {
    await evaluate(`(() => { const el = document.querySelector('[data-nav][data-page="${id}"]'); if (!el) return false; el.click(); return true; })()`);
    const ready = await waitFor(`document.querySelector('.page[data-page="${id}"]') !== null`);
    const page = await evaluate(`(() => { const el = document.querySelector('.page[data-page="${id}"]'); return el ? { id: el.dataset.page, text: el.innerText, actions: Array.from(el.querySelectorAll('[data-action]')).map(x => x.dataset.action) } : null; })()`);
    return { ready, page };
  };
  const setInput = async (selector, value) => evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.disabled) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === ${JSON.stringify(value)};
  })()`);

  try {
    const info = await evaluate('window.ipopDesktop.getInfo()');
    details.info = info;
    check('desktop bridge reports NetDeck 2.9.3', info && info.real === true && info.name === 'NetDeck' && info.version === VERSION, info);
    check('read-only RPC audit is active', !!mutationBreakpoint && await evaluate(`Array.isArray(window.__p0NetworkMutations)`) === true, { breakpointId: mutationBreakpoint });

    await waitFor(`document.querySelector('[data-nav][data-page="events"]') !== null && document.querySelector('[data-nav][data-page="sessions"]') !== null`);
    const nav = await evaluate(`Array.from(document.querySelectorAll('[data-nav]')).map(el => ({ id: el.dataset.page || '', text: el.innerText || '' }))`);
    details.nav = nav;
    for (const [id, label] of [['events', '事件中心'], ['sessions', '排障会话']]) {
      check('navigation contains ' + label, nav.some(item => item.id === id && item.text.includes(label)), nav.find(item => item.id === id));
    }
    check('change center is removed', !nav.some(item => item.id === 'changes' || item.text.includes('变更中心')));

    const removedRpc = await evaluate(`window.ipopReal.invoke('change.list', {})`);
    details.removedRpc = removedRpc;
    check('change RPC family is unavailable', removedRpc && removedRpc.ok === false, removedRpc);

    for (const [id, label] of [['events', '事件中心'], ['sessions', '排障会话']]) {
      const opened = await openPage(id);
      details[id] = { ready: opened.ready, textLength: opened.page && opened.page.text.length, actions: opened.page && opened.page.actions };
      check(label + ' opens from real navigation', opened.ready && opened.page && opened.page.text.includes(label), details[id]);
      check(label + ' has no change-center actions', !(opened.page && opened.page.actions.some(action => action.includes('ops-change'))));
    }

    await openPage('events');
    await waitFor(`(() => { const el = document.querySelector('.page[data-page="events"]'); return el && el.innerText.includes('当前异常') && !el.innerText.includes('正在读取事件'); })()`);
    const eventText = await evaluate(`(() => { const el = document.querySelector('.page[data-page="events"]'); return el ? el.innerText : ''; })()`);
    check('event center presents anomaly workflow or informative empty state', eventText.includes('当前异常') && (eventText.includes('建议动作') || eventText.includes('处理建议') || eventText.includes('当前未发现活动异常')), eventText.slice(0, 1500));
    if (eventText.includes('当前未发现活动异常')) {
      check('event empty state shows source and recovery actions', eventText.includes('监控引擎') && eventText.includes('立即检查'), eventText.slice(0, 1500));
    }
    await capture('events');
    await evaluate(`document.querySelector('[data-action="ops-event-rules"]').click()`);
    const rulesReady = await waitFor(`document.querySelector('[data-rule-field="threshold"]') !== null`);
    const ruleForm = await evaluate(`(() => ({ fields: Array.from(document.querySelectorAll('[data-rule-field]')).map(el => el.dataset.ruleField), jsonEditors: document.querySelectorAll('textarea').length, cards: document.querySelectorAll('.rule-editor').length }))()`);
    check('event rules use visual forms', rulesReady && ruleForm.cards > 0 && ['enabled', 'threshold', 'severity', 'condition', 'cooldownMs', 'silenceMs'].every(field => ruleForm.fields.includes(field)), ruleForm);
    await evaluate(`(() => { const close = document.querySelector('[data-action="close-modal"]'); if (close) close.click(); return true; })()`);
    const rules = await call('event.rules', {});
    details.eventRules = rules;
    check('event rules RPC returns whitelist configuration', rules && typeof rules === 'object' && Object.keys(rules).length > 0, Object.keys(rules || {}));
    const events = await call('event.list', { limit: 20 });
    check('event list RPC returns an array', Array.isArray(events), { count: events.length });

    await openPage('sessions');
    const historyReady = await waitFor(`document.querySelector('#ops-session-list [data-role="ops-session-row"][data-id="${HISTORY_ID}"]') !== null`);
    await evaluate(`(() => { const row = document.querySelector('#ops-session-list [data-role="ops-session-row"][data-id="${HISTORY_ID}"]'); if (!row) return false; row.click(); return true; })()`);
    const historyEditorReady = await waitFor(`(() => {
      const hero = document.querySelector('#ops-session-detail .ops-target-hero');
      const input = document.querySelector('#ops-target-draft');
      const diagnose = document.querySelector('#ops-session-diagnosis [data-action="ops-session-diagnose"]');
      return hero && hero.innerText.includes(${JSON.stringify(HISTORY_TITLE)}) && input && !input.disabled && input.getClientRects().length > 0 && diagnose && diagnose.disabled;
    })()`);
    const historyBefore = await evaluate(`(() => {
      const input = document.querySelector('#ops-target-draft');
      const diagnose = document.querySelector('#ops-session-diagnosis [data-action="ops-session-diagnose"]');
      const diagnosis = document.querySelector('#ops-session-diagnosis');
      return { inputVisible: !!input && !input.disabled && input.getClientRects().length > 0, inputValue: input && input.value, diagnoseDisabled: !!diagnose && diagnose.disabled, guidance: diagnosis && diagnosis.innerText.includes('请先设置排障目标') };
    })()`);
    details.historicalBefore = historyBefore;
    check('historical empty-target session loads from the real sidecar', historyReady, { id: HISTORY_ID });
    check('historical empty-target session exposes inline target input and disables diagnosis', historyEditorReady && historyBefore.inputVisible && historyBefore.diagnoseDisabled && historyBefore.guidance, historyBefore);
    await setInput('#ops-target-draft', '127.0.0.1');
    await evaluate(`(() => { const button = document.querySelector('#ops-session-detail [data-action="ops-session-save-target"]'); if (!button || button.disabled) return false; button.click(); return true; })()`);
    const historySaved = await waitFor(`(() => {
      const hero = document.querySelector('#ops-session-detail .ops-target-hero');
      const diagnose = document.querySelector('#ops-session-diagnosis [data-action="ops-session-diagnose"]');
      return hero && hero.innerText.includes('127.0.0.1') && diagnose && !diagnose.disabled;
    })()`);
    const historicalSession = await call('session.get', { id: HISTORY_ID });
    details.historicalAfter = historicalSession;
    check('saving a historical target persists and enables diagnosis', historySaved && historicalSession && historicalSession.target === '127.0.0.1', historicalSession && { id: historicalSession.id, target: historicalSession.target, status: historicalSession.status });

    check('removed inline new-session form stays absent', await evaluate(`document.querySelector('#ops-session-new') === null`));
    await evaluate(`(() => { const button = document.querySelector('.page[data-page="sessions"] .page-actions [data-action="ops-session-new"]'); if (!button) return false; button.click(); return true; })()`);
    const modalReady = await waitFor(`(() => { const modal = document.querySelector('#modal-root .modal'); return modal && modal.innerText.includes('新建排障会话') && modal.querySelector('[data-role="ops-session-target"]') && modal.querySelector('[data-action="ops-session-create"]'); })()`);
    const modalState = await evaluate(`(() => {
      const modal = document.querySelector('#modal-root .modal');
      const fields = modal ? Array.from(modal.querySelectorAll('.modal-body [data-role^="ops-session-"]')).map(el => el.dataset.role) : [];
      return { title: modal && modal.querySelector('h3') && modal.querySelector('h3').innerText, fields, targetFirst: fields[0] === 'ops-session-target', focusedTarget: document.activeElement && document.activeElement.dataset.role === 'ops-session-target' };
    })()`);
    details.createModal = modalState;
    check('real new-session button opens a target-first modal', modalReady && modalState.title === '新建排障会话' && modalState.targetFirst, modalState);
    await setInput('[data-role="ops-session-title"]', SESSION_TITLE);
    await setInput('[data-role="ops-session-target"]', '127.0.0.1');
    await evaluate(`document.querySelector('#modal-root .modal-foot [data-action="ops-session-create"]').click()`);
    const createdReady = await waitFor(`(() => {
      const row = Array.from(document.querySelectorAll('#ops-session-list [data-role="ops-session-row"]')).find(el => el.innerText.includes(${JSON.stringify(SESSION_TITLE)}));
      const hero = document.querySelector('#ops-session-detail .ops-target-hero');
      return row && hero && hero.innerText.includes(${JSON.stringify(SESSION_TITLE)}) && document.querySelector('#modal-root .modal') === null;
    })()`);
    const sessions = await call('session.list', { limit: 50 });
    const session = sessions.find(item => item.title === SESSION_TITLE);
    details.session = session;
    check('target-first modal creates a real troubleshooting session', createdReady && !!session, session);
    if (session) {
      await evaluate(`(() => { const row = document.querySelector('#ops-session-list [data-role="ops-session-row"][data-id="${session.id}"]'); if (!row) return false; row.click(); return true; })()`);
      const selectedReady = await waitFor(`(() => {
        const row = document.querySelector('#ops-session-list [data-role="ops-session-row"][data-id="${session.id}"]');
        const hero = document.querySelector('#ops-session-detail .ops-target-hero');
        return row && row.classList.contains('selected') && hero && hero.innerText.includes(${JSON.stringify(SESSION_TITLE)});
      })()`);
      const workspace = await evaluate(`(() => {
        const hero = document.querySelector('#ops-session-detail .ops-target-hero');
        const notes = document.querySelector('#ops-session-notes');
        const port = document.querySelector('#ops-session-diagnosis [data-role="ops-diagnosis-port"]');
        const diagnose = document.querySelector('#ops-session-diagnosis [data-action="ops-session-diagnose"]');
        const edit = document.querySelector('#ops-session-detail [data-action="ops-session-edit-target"]');
        return { targetVisible: !!hero && hero.innerText.includes('127.0.0.1'), notesEditable: !!notes && !notes.disabled && notes.getClientRects().length > 0, portEditable: !!port && !port.disabled, diagnosisEnabled: !!diagnose && !diagnose.disabled, editAvailable: !!edit && !edit.disabled };
      })()`);
      details.workspace = workspace;
      check('clicking the session row selects a visible, input-capable target workspace', selectedReady && workspace.targetVisible && workspace.notesEditable && workspace.portEditable && workspace.diagnosisEnabled && workspace.editAvailable, workspace);
      await evaluate(`document.querySelector('#ops-session-detail [data-action="ops-session-edit-target"]').click()`);
      const editReady = await waitFor(`document.querySelector('#ops-target-draft') !== null && !document.querySelector('#ops-target-draft').disabled`);
      await setInput('#ops-target-draft', '127.0.0.1');
      await evaluate(`document.querySelector('#ops-session-detail [data-action="ops-session-save-target"]').click()`);
      const inlineSaved = await waitFor(`document.querySelector('#ops-target-draft') === null && document.querySelector('#ops-session-detail .ops-target-hero').innerText.includes('127.0.0.1')`);
      check('target workspace inline editor accepts and saves input', editReady && inlineSaved, { editReady, inlineSaved });

      await call('session.attach', { id: session.id, evidence: { kind: 'validation', summary: 'read-only evidence token=DUMMY_SECRET', ref: 'windows-2.9.3-probe' } });
      await call('session.update', { id: session.id, patch: { notes: 'Windows P0 read-only validation; no network configuration changed.' } });
      await evaluate(`(() => { const el = document.querySelector('#ops-session-diagnosis [data-action="ops-session-diagnose"]'); if (!el || el.disabled) return false; el.click(); return true; })()`);
      const diagnosisReady = await waitFor(`(() => { const el = document.querySelector('#ops-session-diagnosis'); return el && el.innerText.includes('诊断结论') && el.innerText.includes('完成于') && !el.innerText.includes('正在执行只读诊断'); })()`, 45000);
      const persisted = await call('session.get', { id: session.id });
      const evidence = Array.isArray(persisted.evidence) ? persisted.evidence : [];
      const diagnosis = evidence.find(item => item.kind === 'diagnosis' && item.details && item.details.readOnly === true);
      const steps = diagnosis && Array.isArray(diagnosis.details.steps) ? diagnosis.details.steps : [];
      details.diagnosis = diagnosis ? diagnosis.details : null;
      check('one-click read-only diagnosis completes and renders', diagnosisReady && !!diagnosis && ['summary', 'conclusions', 'recommendations'].every(key => diagnosis.details[key]), diagnosisReady ? { level: diagnosis && diagnosis.details.level, summary: diagnosis && diagnosis.details.summary } : 'diagnosis did not finish');
      check('diagnosis retains all seven ordered read-only stages', steps.length === 7 && ['snapshot', 'dns', 'adapter', 'route', 'target-ping', 'gateway-ping', 'tcping'].every((name, index) => steps[index] && steps[index].name === name), steps.map(item => item.name));
      check('diagnosis persists bounded structured evidence', evidence.filter(item => item.kind === 'diagnosis-step').length >= 6 && evidence.filter(item => item.kind === 'diagnosis').length >= 1, { total: evidence.length, steps: evidence.filter(item => item.kind === 'diagnosis-step').length, reports: evidence.filter(item => item.kind === 'diagnosis').length });
      await capture('sessions');
      const exported = await call('session.export', { id: session.id });
      details.sessionExport = exported;
      check('session evidence and diagnosis export as redacted Markdown', exported && typeof exported.text === 'string' && exported.text.includes(SESSION_TITLE) && exported.text.includes('"conclusions"') && !exported.text.includes('DUMMY_SECRET'), { fileName: exported && exported.fileName, bytes: exported && exported.text.length });
      const closed = await call('session.close', { id: session.id });
      check('session center closes a real session', closed && (closed.status === 'closed' || closed.closed === true), closed && closed.status);
    }

    const sidecarPath = path.join(USER_DATA, SIDECAR);
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    const items = sidecar && Array.isArray(sidecar.items) ? sidecar.items : [];
    const storedSession = session && items.find(item => item._record === 'session' && item.id === session.id);
    const storedHistory = items.find(item => item._record === 'session' && item.id === HISTORY_ID);
    const storedEvidence = session ? items.filter(item => item._record === 'evidence' && item.sessionId === session.id) : [];
    details.persistence = { session: storedSession || null, historical: storedHistory || null, evidenceCount: storedEvidence.length };
    check('session, evidence, close state and historical repair persist in the sidecar', !!storedSession && storedSession.status === 'closed' && storedSession.target === '127.0.0.1' && String(storedSession.notes || '').includes('no network configuration changed') && storedEvidence.length >= 9 && !!storedHistory && storedHistory.target === '127.0.0.1', { sessionStatus: storedSession && storedSession.status, notes: storedSession && storedSession.notes, evidenceCount: storedEvidence.length, historicalTarget: storedHistory && storedHistory.target });
    const sidecars = ['ops-events.json', 'ops-changes.json', 'ops-sessions.json', 'ops-event-rules.json'].map(name => ({ name, exists: fs.existsSync(path.join(USER_DATA, name)) }));
    details.sidecars = sidecars;
    check('session and event sidecars persist without change-center data', fs.existsSync(USER_DATA) && sidecars.find(item => item.name === 'ops-sessions.json').exists && !sidecars.find(item => item.name === 'ops-changes.json').exists, sidecars);

    const networkMutations = await evaluate('window.__p0NetworkMutations');
    details.networkMutations = networkMutations;
    check('validation performs no network configuration mutations', Array.isArray(networkMutations) && networkMutations.length === 0, networkMutations);
    const layout = await evaluate(`({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth, active: document.querySelector('.page[data-page]') && document.querySelector('.page[data-page]').dataset.page })`);
    details.layout = layout;
    check('renderer has no horizontal overflow on P0 page', layout.scrollWidth <= layout.width + 1, layout);
    check('renderer has no uncaught runtime exceptions', exceptions.length === 0, exceptions);
  } finally {
    if (client && mutationBreakpoint) {
      try { await client.send('Debugger.removeBreakpoint', { breakpointId: mutationBreakpoint }); } catch { }
      try { await client.send('Debugger.disable'); } catch { }
    }
    client.close();
  }
}

function writeOutputs(fatal) {
  const passed = results.filter(item => item.pass).length;
  const payload = { version: VERSION, label: LABEL, time: new Date().toISOString(), passed, failed: results.length - passed, results, details };
  if (fatal) payload.fatal = String(fatal && fatal.message ? fatal.message : fatal);
  const lines = results.map(item => (item.pass ? 'PASS ' : 'FAIL ') + item.name);
  if (fatal) lines.push('FATAL ' + payload.fatal);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `windows-293-${LABEL}-validation.json`), JSON.stringify(payload, null, 2));
  fs.writeFileSync(path.join(OUT, `windows-293-${LABEL}-validation.log`), lines.join('\r\n') + '\r\n');
}

if (process.argv.includes('--seed-history')) {
  try {
    seedHistoricalEmptyTarget();
  } catch (err) {
    console.error('WINDOWS_293_P0_HISTORY_SEED_FATAL', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
} else {
  main().then(() => {
    writeOutputs();
    const failed = results.filter(item => !item.pass).length;
    console.log('WINDOWS_293_P0_VALIDATION_DONE label=' + LABEL + ' passed=' + (results.length - failed) + ' failed=' + failed);
    process.exitCode = failed ? 2 : 0;
  }).catch(err => {
    console.error('WINDOWS_293_P0_VALIDATION_FATAL', err && err.stack ? err.stack : err);
    try { writeOutputs(err); } catch (writeError) { console.error('WINDOWS_293_P0_OUTPUT_FATAL', writeError && writeError.stack ? writeError.stack : writeError); }
    process.exitCode = 1;
  });
}
