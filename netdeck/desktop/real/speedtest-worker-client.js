'use strict';

const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');

const METHODS = [
  'getState', 'setFocusPeer', 'getConfig', 'updateConfig',
  'startServer', 'stopServer', 'startClient', 'stopClient',
  'reportText', 'getHistory', 'getHistoryReport', 'deleteHistory',
  'clearHistory', 'dispose', 'forceClose'
];
const ALLOWED_METHODS = new Set(METHODS);
const ALLOWED_EVENTS = new Set(['state', 'config', 'tick', 'done', 'peer-report']);
const CALL_TIMEOUT_MS = 30000;
const DISPOSE_TIMEOUT_MS = 15000;

function workerError(message, code, retryable, stack) {
  const err = new Error(message);
  err.code = code;
  err.retryable = retryable;
  if (stack) err.stack = stack;
  return err;
}

function remoteError(info) {
  const value = info || {};
  return workerError(value.message || 'SpeedTest Worker 调用失败', value.code, value.retryable, value.stack);
}

function validId(id) {
  return (typeof id === 'string' && id.length > 0) || (typeof id === 'number' && Number.isFinite(id));
}

class SpeedTestWorkerClient extends EventEmitter {
  constructor(options) {
    super();
    const opts = options || {};
    this.dataDir = String(opts.dataDir || '');
    this.getStack = typeof opts.getStack === 'function' ? opts.getStack : () => 'both';
    this.getRetransSegs = typeof opts.getRetransSegs === 'function' ? opts.getRetransSegs : null;
    this.logger = typeof opts.logger === 'function' ? opts.logger : () => { };
    this.session = null;
    this.pending = new Map();
    this.retransRequests = new Map();
    this.nextCallId = 0;

    for (const method of METHODS) {
      if (method === 'dispose' || method === 'forceClose') continue;
      this[method] = (...args) => this.invoke(method, args);
    }
  }

  log(message) {
    try { this.logger(message); } catch { }
  }

  getSession() {
    if (this.session) return this.session;
    const worker = new Worker(require.resolve('./speedtest-worker'), { workerData: { dataDir: this.dataDir } });
    const session = { worker, ready: false, readyWaiters: new Set(), failure: null };
    this.session = session;
    worker.on('message', message => {
      if (this.session === session) this.handleMessage(session, message);
    });
    worker.on('error', err => this.failSession(session, workerError(
      'SpeedTest Worker 错误：' + ((err && err.message) || String(err)),
      (err && err.code) || 'SPEEDTEST_WORKER_ERROR', true, err && err.stack
    )));
    worker.on('exit', code => this.failSession(session, workerError(
      'SpeedTest Worker 已退出（code=' + code + '）', 'SPEEDTEST_WORKER_EXIT', true
    )));
    return session;
  }

  waitReady(session, timeout) {
    if (session.ready) return Promise.resolve();
    if (session.failure) return Promise.reject(session.failure);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        session.readyWaiters.delete(waiter);
        reject(workerError('SpeedTest Worker 就绪超时', 'SPEEDTEST_READY_TIMEOUT', true));
      }, timeout);
      session.readyWaiters.add(waiter);
    });
  }

  settleReady(session) {
    if (session.ready) return;
    session.ready = true;
    for (const waiter of session.readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    session.readyWaiters.clear();
  }

  flushEvents(session) {
    for (const item of session.earlyEvents || []) this.emit(item.event, item.payload);
    session.earlyEvents = [];
  }

  handleMessage(session, message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    if (message.type === 'ready') {
      this.settleReady(session);
      this.flushEvents(session);
      return;
    }
    if (message.type === 'event') {
      if (!ALLOWED_EVENTS.has(message.event)) return;
      if (!session.ready) {
        if (!session.earlyEvents) session.earlyEvents = [];
        session.earlyEvents.push({ event: message.event, payload: message.payload });
      } else {
        this.emit(message.event, message.payload);
      }
      return;
    }
    if (message.type === 'log') {
      this.log(String(message.message == null ? '' : message.message));
      return;
    }
    if (message.type === 'request' && message.kind === 'retrans-segs' && validId(message.id)) {
      this.handleRetransRequest(session, message.id);
      return;
    }
    if (message.type === 'response' && validId(message.id)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(remoteError(message.error));
    }
  }

  handleRetransRequest(session, id) {
    if (this.retransRequests.has(id)) return;
    const request = { timer: null };
    request.timer = setTimeout(() => {
      this.retransRequests.delete(id);
      this.sendCallbackResponse(session, id, false, workerError(
        '获取 TCP 重传计数超时', 'SPEEDTEST_CALLBACK_TIMEOUT', true
      ));
    }, CALL_TIMEOUT_MS);
    this.retransRequests.set(id, request);
    /* Invoke asynchronously so neither this message handler nor other engine
       calls wait for the parent callback. */
    Promise.resolve().then(() => this.getRetransSegs ? this.getRetransSegs() : null).then(
      result => {
        if (!this.retransRequests.has(id)) return;
        this.retransRequests.delete(id);
        clearTimeout(request.timer);
        this.sendCallbackResponse(session, id, true, result);
      },
      err => {
        if (!this.retransRequests.has(id)) return;
        this.retransRequests.delete(id);
        clearTimeout(request.timer);
        this.sendCallbackResponse(session, id, false, err);
      }
    );
  }

  sendCallbackResponse(session, id, ok, value) {
    if (this.session !== session) return;
    try {
      session.worker.postMessage(ok
        ? { type: 'response', id, ok: true, result: value }
        : { type: 'response', id, ok: false, error: {
          message: (value && value.message) || String(value),
          code: value && value.code,
          retryable: value && value.retryable,
          stack: value && value.stack
        } });
    } catch (err) {
      try {
        session.worker.postMessage({ type: 'response', id, ok: false, error: {
          message: err.message, code: err.code, retryable: false, stack: err.stack
        } });
      } catch { this.log('SpeedTest 回调响应发送失败：' + err.message); }
    }
  }

  sendCall(session, method, args, timeout) {
    const id = 'call-' + (++this.nextCallId);
    return new Promise((resolve, reject) => {
      const pending = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.pending.delete(id);
          reject(workerError('SpeedTest 调用超时：' + method, 'SPEEDTEST_CALL_TIMEOUT', true));
        }, timeout)
      };
      this.pending.set(id, pending);
      try {
        session.worker.postMessage({ type: 'call', id, method, args });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
        reject(err);
      }
    });
  }

  async invoke(method, args) {
    if (!ALLOWED_METHODS.has(method)) {
      throw workerError('不允许的 SpeedTest 方法：' + String(method), 'SPEEDTEST_METHOD_NOT_ALLOWED', false);
    }
    const session = this.getSession();
    try {
      await this.waitReady(session, CALL_TIMEOUT_MS);
    } catch (err) {
      if (this.session === session) this.failSession(session, err);
      throw err;
    }
    if (this.session !== session || session.failure) throw session.failure || workerError(
      'SpeedTest Worker 已终止', 'SPEEDTEST_WORKER_TERMINATED', true
    );
    if (method === 'startServer' || method === 'startClient') {
      /* MessagePort preserves ordering: the synchronous stack snapshot is
         installed before the start call is delivered. */
      const currentStack = this.getStack();
      session.worker.postMessage({ type: 'set-stack', stack: String(currentStack || 'both') });
    }
    return this.sendCall(session, method, args, CALL_TIMEOUT_MS);
  }

  rejectPending(err) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    for (const request of this.retransRequests.values()) clearTimeout(request.timer);
    this.retransRequests.clear();
  }

  terminateSession(session, err) {
    if (!session || this.session !== session) return;
    this.session = null;
    this.rejectPending(err || workerError('SpeedTest Worker 已终止', 'SPEEDTEST_WORKER_TERMINATED', true));
    for (const waiter of session.readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err || workerError('SpeedTest Worker 已终止', 'SPEEDTEST_WORKER_TERMINATED', true));
    }
    session.readyWaiters.clear();
    session.worker.removeAllListeners('message');
    session.worker.removeAllListeners('error');
    session.worker.removeAllListeners('exit');
    try {
      const termination = session.worker.terminate();
      if (termination && typeof termination.catch === 'function') {
        termination.catch(terminateError => this.log('SpeedTest Worker 终止失败：' + terminateError.message));
      }
    } catch (terminateError) {
      this.log('SpeedTest Worker 终止失败：' + terminateError.message);
    }
  }

  failSession(session, err) {
    if (this.session !== session) return;
    this.log(err.message);
    this.terminateSession(session, err);
  }

  async dispose() {
    /* Disposing an unused Backend must not create a worker. */
    const session = this.session;
    if (!session) return;
    const deadline = Date.now() + DISPOSE_TIMEOUT_MS;
    try {
      await this.waitReady(session, Math.max(1, deadline - Date.now()));
      if (this.session === session && !session.failure) {
        await this.sendCall(session, 'dispose', [], Math.max(1, deadline - Date.now()));
      }
    } catch (err) {
      this.log('SpeedTest 清理失败：' + err.message);
    } finally {
      this.terminateSession(session, workerError('SpeedTest Worker 已终止', 'SPEEDTEST_WORKER_TERMINATED', false));
    }
  }

  forceClose() {
    /* Termination starts synchronously; the resolved Promise keeps the proxy's
       method contract without delaying Backend.forceClose(). */
    this.terminateSession(this.session, workerError('SpeedTest Worker 已强制关闭', 'SPEEDTEST_WORKER_FORCE_CLOSED', false));
    return Promise.resolve();
  }
}

module.exports = { SpeedTestWorkerClient };
