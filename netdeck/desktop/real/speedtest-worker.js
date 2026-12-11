'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { SpeedTest } = require('./speedtest');

const METHODS = new Set([
  'getState', 'setFocusPeer', 'getConfig', 'updateConfig',
  'startServer', 'stopServer', 'startClient', 'stopClient',
  'reportText', 'getHistory', 'getHistoryReport', 'deleteHistory',
  'clearHistory', 'dispose', 'forceClose'
]);
const EVENTS = new Set(['state', 'config', 'tick', 'done', 'peer-report']);

let engine;
let methods;
let stack = 'both';
let ready = false;
let requestSequence = 0;
const earlyEvents = [];
const retransRequests = new Map();

function post(message) {
  parentPort.postMessage(message);
}

function validId(id) {
  return (typeof id === 'string' && id.length > 0) || (typeof id === 'number' && Number.isFinite(id));
}

function errorInfo(err) {
  return {
    message: (err && err.message) || String(err),
    code: err && err.code,
    retryable: err && err.retryable,
    stack: err && err.stack
  };
}

function emitEvent(event, payload) {
  if (!EVENTS.has(event)) return;
  if (!ready) earlyEvents.push({ event, payload });
  else post({ type: 'event', event, payload });
}

function requestRetransSegs() {
  return new Promise((resolve, reject) => {
    const id = 'retrans-' + (++requestSequence);
    const timer = setTimeout(() => {
      retransRequests.delete(id);
      const err = new Error('获取 TCP 重传计数超时');
      err.code = 'SPEEDTEST_CALLBACK_TIMEOUT';
      err.retryable = true;
      reject(err);
    }, 30000);
    retransRequests.set(id, { resolve, reject, timer });
    post({ type: 'request', id, kind: 'retrans-segs' });
  });
}

function sendResponse(id, ok, value) {
  try {
    post(ok
      ? { type: 'response', id, ok: true, result: value }
      : { type: 'response', id, ok: false, error: errorInfo(value) });
  } catch (err) {
    /* Return clone failures to the caller instead of leaving it pending. */
    try {
      post(ok
        ? { type: 'response', id, ok: false, error: errorInfo(err) }
        : { type: 'log', message: 'speedtest error serialization failed: ' + err.message });
    } catch { }
  }
}

function handleCall(message) {
  const { id, method, args } = message;
  if (!validId(id)) return;
  if (!ready || !methods || typeof method !== 'string' || !METHODS.has(method) || !Array.isArray(args)) {
    const err = new Error('不允许的 SpeedTest 方法：' + String(method));
    err.code = 'SPEEDTEST_METHOD_NOT_ALLOWED';
    err.retryable = false;
    sendResponse(id, false, err);
    return;
  }
  let result;
  try {
    /* The table has a null prototype and contains only explicitly bound public
       methods, so callers cannot reach constructor/prototype/other properties. */
    result = methods[method](...args);
  } catch (err) {
    sendResponse(id, false, err);
    return;
  }
  /* Do not await here: parent callback requests and further calls must remain
     serviceable while an engine method is running. */
  Promise.resolve(result).then(
    value => sendResponse(id, true, value),
    err => sendResponse(id, false, err)
  );
}

/* An idle engine has no sockets or timers; explicitly retain the worker's
   MessagePort so the worker thread remains available for later IPC calls. */
parentPort.ref();
parentPort.on('message', message => {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  if (message.type === 'set-stack') {
    stack = String(message.stack || 'both');
    return;
  }
  if (message.type === 'response') {
    const pending = retransRequests.get(message.id);
    if (!pending) return;
    retransRequests.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.result);
    else {
      const info = message.error || {};
      const err = new Error(info.message || 'TCP 重传计数读取失败');
      err.code = info.code;
      err.retryable = info.retryable;
      if (info.stack) err.stack = info.stack;
      pending.reject(err);
    }
    return;
  }
  if (message.type === 'call') handleCall(message);
});

try {
  engine = new SpeedTest({
    dataDir: workerData && workerData.dataDir,
    getStack: () => stack,
    getRetransSegs: requestRetransSegs,
    logger: message => post({ type: 'log', message: String(message == null ? '' : message) })
  });
  methods = Object.create(null);
  for (const method of METHODS) {
    if (typeof engine[method] !== 'function') throw new Error('SpeedTest 缺少方法：' + method);
    methods[method] = engine[method].bind(engine);
  }
  for (const event of EVENTS) engine.on(event, payload => emitEvent(event, payload));

  /* Publish readiness only after all listeners exist. Events emitted during
     construction are queued ahead of this handshake and flushed afterwards. */
  post({ type: 'ready' });
  ready = true;
  for (const item of earlyEvents) post({ type: 'event', event: item.event, payload: item.payload });
  earlyEvents.length = 0;
} catch (err) {
  post({ type: 'response', id: 'startup', ok: false, error: errorInfo(err) });
  throw err;
}
