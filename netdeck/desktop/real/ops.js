'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PRIVATE_KEY = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
// Also covers snake-case, dashed and camel-case API-key spellings in free text.
const KEY_VALUE = /(\b(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|community|authorization)\b["']?\s*(?:=|:)\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/gi;
const CLI_SECRET = /(--(?:password|passwd|pwd|passphrase|secret|token|api-key|community|authorization)(?:\s+|=))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/gi;

function nowTime(time) {
  if (time instanceof Date) return time.toISOString();
  if (typeof time === 'number' && Number.isFinite(time)) return new Date(time).toISOString();
  if (typeof time === 'string' && time.trim()) {
    const parsed = new Date(time);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

function timeMs(value, fallback) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = typeof value === 'string' ? new Date(value).getTime() : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

/** Redact credentials in text without changing addresses, CIDRs, ports or other network data. */
function redactText(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(PRIVATE_KEY, (_all, kind) => `-----BEGIN ${kind}-----\n[REDACTED_PRIVATE_KEY]\n-----END ${kind}-----`)
    .replace(URL_USERINFO, '$1[REDACTED]@')
    .replace(CLI_SECRET, '$1[REDACTED]')
    .replace(KEY_VALUE, (all, prefix) => {
      const match = all.slice(prefix.length);
      const quote = match[0] === '"' ? '"' : match[0] === "'" ? "'" : '';
      return quote ? `${prefix}${quote}[REDACTED]${quote}` : `${prefix}[REDACTED]`;
    });
}

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

function operationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* absent or already renamed */ }
    throw error;
  }
}

/** A small, atomic JSON sidecar collection. Newest entries are kept first. */
class OpsStore {
  constructor(dir, fileName, options) {
    const opts = options || {};
    if (typeof dir !== 'string' || !dir) throw new TypeError('OpsStore dir is required');
    if (typeof fileName !== 'string' || !fileName || path.basename(fileName) !== fileName || fileName === '.' || fileName === '..') {
      throw new TypeError('OpsStore fileName must be a plain file name');
    }
    this.dir = dir;
    this.fileName = fileName;
    this.file = path.join(dir, fileName);
    this.maxItems = Number.isFinite(opts.maxItems) ? Math.max(0, Math.floor(opts.maxItems)) : 1000;
    this.maxAgeMs = Number.isFinite(opts.maxAgeMs) ? Math.max(0, opts.maxAgeMs) : 0;
    this.onError = typeof opts.onError === 'function' ? opts.onError : null;
    this.lastError = '';
    this.items = this.load();
  }

  load() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        this.lastError = String(error && error.message || error);
        try { this.onError && this.onError(this.lastError); } catch { /* error hooks cannot break recovery */ }
      }
      return [];
    }
    const items = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.items) ? parsed.items : [];
    this.items = items.filter(item => item && typeof item === 'object' && !Array.isArray(item));
    this.trim();
    return this.items;
  }

  save() {
    try {
      this.trim();
      writeJsonAtomic(this.file, { version: 1, items: this.items });
      this.lastError = '';
      return true;
    } catch (error) {
      this.lastError = String(error && error.message || error);
      try { this.onError && this.onError(this.lastError); } catch { /* keep the original write error */ }
      throw error;
    }
  }

  all() {
    return clone(this.items);
  }

  add(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError('item must be an object');
    const entry = clone(item);
    if (!entry.id) entry.id = makeId('item');
    if (!entry.createdAt) entry.createdAt = nowTime();
    if (this.items.some(existing => existing.id === entry.id)) {
      throw operationError('DUPLICATE_ID', `Duplicate item id: ${entry.id}`);
    }
    this.items.unshift(entry);
    this.trim();
    this.save();
    return clone(entry);
  }

  update(idOrItem, patch) {
    const item = typeof idOrItem === 'object' && idOrItem ? idOrItem : null;
    const id = item ? item.id : idOrItem;
    const changes = item ? idOrItem : patch;
    const index = this.items.findIndex(entry => entry.id === id);
    if (index < 0) return null;
    if (changes && typeof changes === 'object') this.items[index] = { ...this.items[index], ...clone(changes), id };
    this.save();
    return clone(this.items[index]);
  }

  remove(id) {
    const index = this.items.findIndex(entry => entry.id === id);
    if (index < 0) return false;
    this.items.splice(index, 1);
    this.save();
    return true;
  }

  removeWhere(predicate) {
    const previous = this.items;
    this.items = previous.filter(item => !predicate(item));
    const removed = previous.length - this.items.length;
    if (!removed) return 0;
    try {
      this.save();
    } catch (error) {
      this.items = previous;
      throw error;
    }
    return removed;
  }

  trim() {
    const before = this.items.length;
    if (this.maxAgeMs > 0) {
      const cutoff = Date.now() - this.maxAgeMs;
      this.items = this.items.filter(item => {
        const stamp = item.createdAt || item.firstSeen || item.startedAt || item.startAt || item.time;
        // Entries without a timestamp are intentionally retained.
        return stamp === undefined || timeMs(stamp, cutoff + 1) >= cutoff;
      });
    }
    if (this.items.length > this.maxItems) this.items = this.items.slice(0, this.maxItems);
    return before - this.items.length;
  }
}

const DEFAULT_EVENT_RULES = Object.freeze({
  'ping.state': Object.freeze({ threshold: 3, severity: 'warning', condition: 'failure' }),
  'ping.failed': Object.freeze({ threshold: 1, severity: 'warning', condition: 'failure' }),
  'batch.done': Object.freeze({ threshold: 1, severity: 'warning', condition: 'failure' }),
  'services.state': Object.freeze({ threshold: 1, severity: 'warning', condition: 'degraded' }),
  'service.down': Object.freeze({ threshold: 1, severity: 'critical', condition: 'failure' }),
  'host.down': Object.freeze({ threshold: 1, severity: 'warning', condition: 'failure' }),
  'network.down': Object.freeze({ threshold: 1, severity: 'critical', condition: 'failure' }),
  'snmp.trap': Object.freeze({ threshold: 1, severity: 'warning', condition: 'always' }),
  'terminal.hostkey': Object.freeze({ threshold: 1, severity: 'warning', condition: 'always' }),
  'capture.analysis': Object.freeze({ threshold: 1, severity: 'warning', condition: 'warning' }),
  'lanim.security': Object.freeze({ threshold: 1, severity: 'critical', condition: 'always' }),
  'lanim.file-error': Object.freeze({ threshold: 1, severity: 'warning', condition: 'always' })
});
const EVENT_WHITELIST = Object.freeze(Object.keys(DEFAULT_EVENT_RULES));

function eventData(data) {
  if (!data || typeof data !== 'object') return {};
  for (const key of ['event', 'ping', 'batch', 'scan', 'trap', 'capture', 'analysis', 'row', 'security']) {
    if (data[key] && typeof data[key] === 'object') return { ...data, ...data[key] };
  }
  return data;
}

function eventCondition(data, condition, type) {
  const value = eventData(data);
  if (condition === 'always') return 'active';
  if (condition === 'failure' && /(?:failed|down)$/.test(type || '') && value.ok !== true && value.healthy !== true) return 'active';
  const state = String(value.status || value.state || '').toLowerCase();
  const failed = value.ok === false || value.success === false || value.healthy === false ||
    ['failed', 'failure', 'error', 'down', 'timeout', 'unreachable', 'degraded', 'warning', 'warn', 'critical'].includes(state) ||
    Number(value.failed) > 0;
  if (condition === 'failure') return failed ? 'active' : state || value.ok === true || value.healthy === true ? 'resolved' : 'ignore';
  if (condition === 'degraded') return failed || state === 'running' || state === 'stopped' ? 'active' : 'resolved';
  if (condition === 'warning') {
    const severity = String(value.severity || '').toLowerCase();
    return failed || ['warning', 'warn', 'critical', 'error'].includes(severity) ? 'active' : 'resolved';
  }
  return 'ignore';
}

class EventCenter {
  constructor(options) {
    const opts = options || {};
    this.store = opts.store;
    this.rulesStore = opts.rulesStore || null;
    this.emit = typeof opts.emit === 'function' ? opts.emit : () => {};
    this.cooldownMs = Number.isFinite(opts.cooldownMs) ? Math.max(0, opts.cooldownMs) : 60000;
    const savedRules = this.rulesStore && this.rulesStore.all()[0];
    this._rules = savedRules && savedRules.rules && typeof savedRules.rules === 'object'
      ? this._normalizeRules(savedRules.rules) : { ...DEFAULT_EVENT_RULES };
    for (const event of this.store.all()) {
      if (event.status === 'open' || event.status === 'active' || event.status === 'acknowledged') {
        event.status = 'resolved';
        event.resolvedAt = nowTime();
        event.recovered = true;
        this.store.update(event);
        this._publish(event, 'resolved');
      }
    }
  }

  _normalizeRules(next) {
    const rules = {};
    for (const [type, rule] of Object.entries(next)) {
      if (!EVENT_WHITELIST.includes(type)) continue;
      const threshold = Number(rule && rule.threshold);
      const cooldownMs = Number(rule && rule.cooldownMs);
      const silenceMs = Number(rule && rule.silenceMs);
      rules[type] = {
        enabled: !rule || rule.enabled !== false,
        threshold: Number.isFinite(threshold) ? Math.max(1, Math.floor(threshold)) : 1,
        severity: ['info', 'warning', 'critical'].includes(rule && rule.severity) ? rule.severity : 'warning',
        condition: ['failure', 'degraded', 'warning', 'always'].includes(rule && rule.condition) ? rule.condition : 'failure',
        cooldownMs: Number.isFinite(cooldownMs) ? Math.max(0, Math.floor(cooldownMs)) : 60000,
        silenceMs: Number.isFinite(silenceMs) ? Math.max(0, Math.floor(silenceMs)) : 0
      };
    }
    return rules;
  }

  rules(next) {
    if (next === undefined) return clone(this._rules);
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw new TypeError('rules must be an object');
    this._rules = this._normalizeRules(next);
    if (this.rulesStore) {
      const record = this.rulesStore.all()[0];
      if (record) this.rulesStore.update(record.id, { rules: clone(this._rules), updatedAt: nowTime() });
      else this.rulesStore.add({ id: 'event-rules', rules: clone(this._rules), updatedAt: nowTime() });
    }
    return clone(this._rules);
  }

  _publish(event, notification) {
    try { this.emit({ ...clone(event), notification }); } catch { /* observers must not affect persistence */ }
  }

  observe(type, data, time) {
    if (typeof type !== 'string' || !EVENT_WHITELIST.includes(type)) return null;
    const rule = this._rules[type] || DEFAULT_EVENT_RULES[type];
    if (rule.enabled === false) return null;
    const condition = eventCondition(data, rule.condition, type);
    if (condition === 'ignore') return null;
    const value = eventData(data);
    const at = timeMs(time, Date.now());
    const iso = new Date(at).toISOString();
    const target = String(value.target || value.host || value.ip || value.sourceAddr || value.adapterId || '').slice(0, 500);
    const source = String(value.source || type.split('.')[0]).slice(0, 100);
    let code = String(value.code || value.errorCode || type.toUpperCase().replace(/[.-]/g, '_')).slice(0, 100);
    let fp = [source, type, target, code].join('|');
    let event = this.store.all().find(item => item.fingerprint === fp && item.status !== 'resolved');
    if (condition === 'resolved' && !value.code && !value.errorCode) {
      const candidate = this.store.all().find(item => item.source === source && item.type === type && item.target === target && item.status !== 'resolved');
      if (candidate) {
        event = candidate;
        code = candidate.code;
        fp = candidate.fingerprint;
      }
    }
    if (condition === 'resolved') {
      if (!event) return null;
      event.status = 'resolved';
      event.resolvedAt = iso;
      event.updatedAt = iso;
      event = this.store.update(event);
      this._publish(event, 'resolved');
      return event;
    }
    const count = event ? Number(event.count || 1) + 1 : 1;
    if (count < rule.threshold && event) {
      if (event.status === 'pending') {
        event.count = count;
        event.lastSeen = iso;
        this.store.update(event);
      }
      return null;
    }
    if (!event && count < rule.threshold) {
      // Below-threshold occurrences are counted by fingerprint without creating noise.
      const pending = this.store.all().find(item => item.fingerprint === fp && item.status === 'pending');
      if (pending) {
        pending.count = count;
        pending.lastSeen = iso;
        this.store.update(pending);
      } else {
        this.store.add({
          id: makeId('evt'), type, source,
          severity: ['info', 'warning', 'critical'].includes(value.severity) ? value.severity : rule.severity,
          title: redactText(String(value.title || `${type}: ${target || source}`)).slice(0, 300),
          summary: redactText(String(value.summary || value.message || value.error || 'Network condition detected')).slice(0, 1000),
          target, sourceAddr: String(value.sourceAddr || value.sourceIp || value.remoteAddress || '').slice(0, 100),
          adapterId: String(value.adapterId || value.adapter || '').slice(0, 100),
          code, fingerprint: fp, count, status: 'pending', firstSeen: iso, lastSeen: iso,
          ackAt: null, silenceUntil: null, changeId: value.changeId || null, sessionId: value.sessionId || null
        });
      }
      return null;
    }
    if (event && event.status === 'pending') {
      event.status = 'open';
      event.firstSeen = iso;
      event.lastSeen = iso;
      event.count = count;
      event.title = redactText(String(value.title || `${type}: ${target || source}`)).slice(0, 300);
      event.summary = redactText(String(value.summary || value.message || value.error || 'Network condition detected')).slice(0, 1000);
      event.severity = ['info', 'warning', 'critical'].includes(value.severity) ? value.severity : rule.severity;
      event.lastNotifiedAt = iso;
      event = this.store.update(event);
      this._publish(event, 'active');
      return event;
    }
    if (event) {
      event.count = count;
      event.lastSeen = iso;
      event.lastNotifiedAt = event.lastNotifiedAt || event.firstSeen || iso;
      event = this.store.update(event);
      const notifyAfter = Math.max(
        Number.isFinite(rule.cooldownMs) ? rule.cooldownMs : this.cooldownMs,
        Number.isFinite(rule.silenceMs) ? rule.silenceMs : 0
      );
      if (at - timeMs(event.lastNotifiedAt, at) >= notifyAfter && !(event.silenceUntil && timeMs(event.silenceUntil, 0) > at)) {
        event.lastNotifiedAt = iso;
        event = this.store.update(event);
        this._publish(event, 'active');
      }
      return event;
    }
    event = this.store.add({
      id: makeId('evt'), type, source,
      severity: ['info', 'warning', 'critical'].includes(value.severity) ? value.severity : rule.severity,
      title: redactText(String(value.title || `${type}: ${target || source}`)).slice(0, 300),
      summary: redactText(String(value.summary || value.message || value.error || 'Network condition detected')).slice(0, 1000),
      target,
      sourceAddr: String(value.sourceAddr || value.sourceIp || value.remoteAddress || '').slice(0, 100),
      adapterId: String(value.adapterId || value.adapter || '').slice(0, 100),
      code, fingerprint: fp, firstSeen: iso, lastSeen: iso, count,
      status: 'open', ackAt: null, silenceUntil: null, changeId: value.changeId || null,
      sessionId: value.sessionId || null, lastNotifiedAt: iso
    });
    this._publish(event, 'active');
    return event;
  }

  list(options) {
    const opts = typeof options === 'string' ? { status: options } : options || {};
    let events = this.store.all();
    for (const key of ['type', 'source', 'severity', 'status', 'fingerprint']) {
      if (opts[key]) events = events.filter(event => event[key] === opts[key]);
    }
    if (opts.active === true) events = events.filter(event => event.status === 'open' || event.status === 'pending');
    if (opts.query) {
      const query = String(opts.query).toLowerCase();
      events = events.filter(event => `${event.title} ${event.summary} ${event.target} ${event.code}`.toLowerCase().includes(query));
    }
    const offset = Math.max(0, Number(opts.offset) || 0);
    const limit = opts.limit === undefined ? events.length : Math.max(0, Number(opts.limit) || 0);
    return events.slice(offset, offset + limit);
  }

  get(id) {
    return this.store.all().find(event => event.id === id || event.fingerprint === id) || null;
  }

  ack(id, time) {
    const event = this.get(id);
    if (!event) return null;
    return this.store.update({ ...event, ackAt: nowTime(time), status: event.status === 'resolved' ? 'resolved' : 'acknowledged' });
  }

  silence(id, until, time) {
    const event = this.get(id);
    if (!event) return null;
    const at = timeMs(time, Date.now());
    const value = typeof until === 'object' && until ? until.until || until.durationMs : until;
    const end = typeof value === 'number'
      ? (Math.abs(value) > 100000000000 ? value : at + Math.max(0, value))
      : timeMs(value, at + this.cooldownMs);
    return this.store.update({ ...event, silenceUntil: new Date(end).toISOString() });
  }

  resolve(id, time) {
    const event = this.get(id);
    if (!event) return null;
    const resolved = this.store.update({ ...event, status: 'resolved', resolvedAt: nowTime(time) });
    this._publish(resolved, 'resolved');
    return resolved;
  }

  linkSession(id, sessionId) {
    const event = this.get(id);
    const target = String(sessionId || '');
    if (!event || !target || (event.sessionId && event.sessionId !== target)) return event;
    return this.store.update({ ...event, sessionId: target });
  }

  unlinkSession(sessionId) {
    const target = String(sessionId || '');
    if (!target) return 0;
    let removed = 0;
    for (const event of this.store.all()) {
      if (event.sessionId !== target) continue;
      this.store.update({ ...event, sessionId: '' });
      removed += 1;
    }
    return removed;
  }

  export() {
    return JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), rules: this.rules(), events: this.list() }, null, 2);
  }
}

const SESSION_FIELDS = ['title', 'target', 'sourceIp', 'adapterId', 'endAt', 'status', 'notes'];

function publicRecord(record) {
  if (!record) return null;
  const result = { ...record };
  delete result._record;
  return clone(result);
}

function boundedText(value, limit) {
  return redactText(String(value == null ? '' : value)).slice(0, limit);
}

function normalizeDiagnosisPort(value, fallback) {
  const port = Number(value == null || value === '' ? fallback : value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : (fallback == null ? 443 : fallback);
}

function boundedDetails(value, depth) {
  if (depth > 5) return null;
  if (typeof value === 'string') return boundedText(value, 500);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean' || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 40).map(item => boundedDetails(item, depth + 1));
  if (typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value).slice(0, 60)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
      result[String(key).slice(0, 100)] = boundedDetails(item, depth + 1);
    }
    return result;
  }
  return null;
}

class SessionService {
  constructor(options) {
    this.store = options && options.store;
    if (!this.store) throw new TypeError('store is required');
  }

  _sessions() {
    return this.store.all().filter(item => item._record === 'session');
  }

  _evidence(sessionId) {
    return this.store.all().filter(item => item._record === 'evidence' && (!sessionId || item.sessionId === sessionId));
  }

  create(data, target) {
    const input = typeof data === 'string' ? { title: data, target } : data || {};
    const sessionTarget = String(input.target || input.host || '').trim();
    if (!sessionTarget) throw operationError('VALIDATION', '排障目标不能为空');
    const at = nowTime(input.startAt);
    const session = {
      _record: 'session', id: input.id || makeId('ses'), title: boundedText(input.title || ('排障：' + sessionTarget), 300),
      target: boundedText(sessionTarget, 500), sourceIp: boundedText(input.sourceIp || '', 100),
      adapterId: boundedText(input.adapterId || '', 100), diagnosisPort: normalizeDiagnosisPort(input.diagnosisPort, 443),
      startAt: at, endAt: input.endAt ? nowTime(input.endAt) : null,
      status: input.status || 'active', notes: boundedText(input.notes || '', 4000), createdAt: at
    };
    this.store.add(session);
    return this.get(session.id);
  }

  list(options) {
    const opts = options || {};
    let sessions = this._sessions();
    if (opts.status) sessions = sessions.filter(session => session.status === opts.status);
    if (opts.target) sessions = sessions.filter(session => String(session.target || session.host || '').trim() === String(opts.target).trim());
    const offset = Math.max(0, Number(opts.offset) || 0);
    const limit = opts.limit === undefined ? sessions.length : Math.max(0, Number(opts.limit) || 0);
    return sessions.slice(offset, offset + limit).map(publicRecord);
  }

  get(id) {
    return publicRecord(this._sessions().find(session => session.id === id) || null);
  }

  update(id, patch) {
    const session = this.get(id);
    if (!session) return null;
    if (patch && patch.target !== undefined && !String(patch.target || '').trim()) {
      throw operationError('VALIDATION', '排障目标不能为空');
    }
    const changes = {};
    for (const key of SESSION_FIELDS) {
      if (patch && patch[key] !== undefined) changes[key] = ['endAt'].includes(key) && patch[key] ? nowTime(patch[key]) : boundedText(patch[key], key === 'notes' ? 4000 : 500);
    }
    if (patch && patch.target !== undefined) changes.target = boundedText(String(patch.target).trim(), 500);
    if (patch && patch.diagnosisPort !== undefined) {
      const port = normalizeDiagnosisPort(patch.diagnosisPort, 0);
      if (!port) throw operationError('VALIDATION', 'TCPing 端口必须为 1–65535');
      changes.diagnosisPort = port;
    }
    if (changes.status === 'closed' && !changes.endAt) changes.endAt = new Date().toISOString();
    const updated = this.store.update({ ...session, ...changes, _record: 'session' });
    return publicRecord(updated);
  }

  close(id, time) {
    const session = this.get(id);
    if (!session) return null;
    return this.update(id, { status: 'closed', endAt: nowTime(time) });
  }

  delete(id) {
    if (!this.get(id)) return null;
    const removed = this.store.removeWhere(item => item.id === id || (item._record === 'evidence' && item.sessionId === id));
    return { id, removed };
  }

  matchTarget(target) {
    const value = String(target || '').trim().toLowerCase();
    if (!value) return null;
    const matches = this._sessions().filter(session => session.status !== 'closed' && String(session.target || session.host || '').trim().toLowerCase() === value);
    return matches.length === 1 ? publicRecord(matches[0]) : null;
  }

  attach(sessionId, evidence) {
    const session = this.get(sessionId);
    if (!session) return null;
    if (arguments.length > 3) return this.capture(sessionId, evidence, arguments[2], arguments[3]);
    const item = evidence || {};
    const at = nowTime(item.startedAt || item.createdAt);
    const record = {
      _record: 'evidence', id: item.id || makeId('ev'), sessionId, kind: boundedText(item.kind || 'note', 100),
      startedAt: at, endedAt: item.endedAt ? nowTime(item.endedAt) : null,
      summary: boundedText(item.summary || '', 1000), metrics: this._metrics(item.metrics),
      ref: boundedText(item.ref || '', 1000), details: boundedDetails(item.details, 0), redacted: true, createdAt: at
    };
    this.store.add(record);
    return publicRecord(this.store.all().find(entry => entry.id === record.id));
  }

  _metrics(metrics) {
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return {};
    const result = {};
    for (const [key, value] of Object.entries(metrics).slice(0, 30)) {
      if (typeof value === 'number' && Number.isFinite(value)) result[String(key).slice(0, 100)] = value;
      else if (typeof value === 'string') result[String(key).slice(0, 100)] = boundedText(value, 200);
    }
    return result;
  }

  capture(sessionId, kind, params, result) {
    let id = sessionId;
    const input = params && typeof params === 'object' ? params : {};
    const output = result && typeof result === 'object' ? result : {};
    if (!id) {
      const match = this.matchTarget(input.target || output.target);
      id = match && match.id;
    }
    if (!id) return null;
    if (!this.get(id)) return null;
    const summary = boundedText(output.summary || output.message || output.error || input.summary || kind || 'Evidence', 1000);
    return this.attach(id, {
      kind, startedAt: output.startedAt || input.startedAt, endedAt: output.endedAt || input.endedAt,
      summary, metrics: output.metrics || input.metrics, ref: output.ref || input.ref,
      details: output.details || input.details
    });
  }

  removeEvidence(sessionId, evidenceId) {
    const id = evidenceId === undefined ? sessionId : evidenceId;
    const owner = evidenceId === undefined ? null : sessionId;
    const evidence = this._evidence().find(item => item.id === id && (!owner || item.sessionId === owner));
    if (!evidence) return false;
    return this.store.remove(id);
  }

  export(id) {
    const sessions = id ? [this.get(id)].filter(Boolean) : this.list();
    if (id && !sessions.length) throw operationError('NOT_FOUND', 'Session not found');
    const lines = ['# NetDeck session report', ''];
    const escape = value => String(value == null ? '' : value).replace(/[|\r\n]/g, ' ');
    for (const session of sessions) {
      lines.push(`## ${escape(session.title)}`, '', `- Session: ${session.id}`, `- Target: ${escape(session.target || session.host)}`,
        `- Diagnosis source: ${escape(session.sourceIp)}`, `- Adapter: ${escape(session.adapterId)}`,
        `- TCPing port: ${normalizeDiagnosisPort(session.diagnosisPort, 443)}`,
        `- Started: ${session.startAt}`, `- Ended: ${session.endAt || ''}`, `- Status: ${escape(session.status)}`,
        `- Notes: ${escape(session.notes)}`, '', '### Evidence', '');
      const evidence = this._evidence(session.id);
      if (!evidence.length) lines.push('No evidence recorded.', '');
      for (const item of evidence) {
        const metrics = Object.entries(item.metrics || {}).map(([key, value]) => `${key}=${value}`).join(', ');
        lines.push(`#### ${escape(item.kind)} (${item.id})`, '', `- Time: ${item.startedAt} — ${item.endedAt || ''}`,
          `- Summary: ${escape(item.summary)}`, `- Metrics: ${escape(metrics)}`, `- Reference: ${escape(item.ref)}`, '');
        if (item.details && typeof item.details === 'object') {
          lines.push('```json', redactText(JSON.stringify(item.details, null, 2)), '```', '');
        }
      }
    }
    return redactText(lines.join('\n'));
  }
}

module.exports = {
  redactText,
  OpsStore,
  EventCenter,
  SessionService,
  // Explicit, data-only defaults are exported for UI/test introspection.
  EVENT_WHITELIST,
  DEFAULT_EVENT_RULES
};
