/* NetDeck — pure helpers for the packet-sender page state.
   Kept free of DOM and engine access so the same rules used by the UI can be
   exercised by plain Node tests. Loaded before pages3.js / app.js and exposed
   as window.IPOP_SENDCORE in the renderer. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.IPOP_SENDCORE = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function toInt(value) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : NaN;
  }

  /* 引擎回传的 fields 数组、导入 JSON 的对象映射和旧版 field 单字段
     统一转换成界面使用的 items 映射。 */
  function variationStateFrom(raw) {
    const items = {};
    const push = (field, cfg) => {
      if (!field) return;
      const item = cfg || {};
      items[field] = {
        mode: item.mode === 'dec' ? 'dec' : 'inc',
        step: String(item.step == null || item.step === '' ? 1 : item.step),
        every: String(item.every == null || item.every === '' ? 1 : item.every)
      };
    };
    if (raw && typeof raw === 'object') {
      if (Array.isArray(raw.fields)) {
        raw.fields.forEach(entry => {
          if (typeof entry === 'string') push(entry, {});
          else if (entry && entry.field) push(String(entry.field), entry);
        });
      } else if (raw.fields && typeof raw.fields === 'object') {
        Object.keys(raw.fields).forEach(field => push(field, raw.fields[field]));
      } else if (raw.items && typeof raw.items === 'object') {
        Object.keys(raw.items).forEach(field => push(field, raw.items[field]));
      } else if (raw.field) {
        push(String(raw.field), raw);
      }
    }
    /* 字段存在即启用；旧配置里 enabled=false 的字段在导入时被清空。 */
    return { enabled: Object.keys(items).length > 0, items };
  }

  /* 按当前模板允许的字段过滤，返回页面使用的 { field, label, mode, step, every }。
     兼容旧版单字段 raw.field；字段是否存在就是唯一的开关。 */
  function variationItems(raw, allowedFields) {
    const allowed = Array.isArray(allowedFields) ? allowedFields : [];
    const source = raw && typeof raw === 'object' ? raw : {};
    const map = {};
    if (source.items && typeof source.items === 'object') {
      Object.keys(source.items).forEach(field => { map[field] = source.items[field] || {}; });
    } else if (source.field) {
      map[String(source.field)] = { mode: source.mode, step: source.step, every: source.every };
    }
    const items = allowed.filter(f => Object.prototype.hasOwnProperty.call(map, f[0])).map(f => {
      const cfg = map[f[0]] || {};
      return {
        field: f[0],
        label: f[1],
        mode: cfg.mode === 'dec' ? 'dec' : 'inc',
        step: cfg.step == null || cfg.step === '' ? '1' : String(cfg.step),
        every: cfg.every == null || cfg.every === '' ? '1' : String(cfg.every)
      };
    });
    return { enabled: items.length > 0, items };
  }

  /* 预设只操作当前模板真实存在的字段；ARP/MAC 没有端口，就不会硬塞进去。 */
  function variationPresetFields(allowedFields, preset) {
    const allowed = (Array.isArray(allowedFields) ? allowedFields : []).map(f => Array.isArray(f) ? f[0] : String(f));
    if (preset === 'clear') return [];
    if (preset === 'all') return allowed.slice();
    if (preset === 'source') {
      const pick = allowed.indexOf('srcIp') >= 0 ? 'srcIp' : allowed.find(f => /^src/i.test(f));
      return pick ? [pick] : [];
    }
    if (preset === 'endpoints') {
      if (allowed.indexOf('srcIp') >= 0 && allowed.indexOf('dstIp') >= 0) return ['srcIp', 'dstIp'];
      if (allowed.indexOf('srcMac') >= 0 && allowed.indexOf('dstMac') >= 0) return ['srcMac', 'dstMac'];
      if (allowed.indexOf('srcIp') >= 0 && allowed.indexOf('groupIp') >= 0) return ['srcIp', 'groupIp'];
      return allowed.slice(0, 2);
    }
    return [];
  }

  /* 发送网卡的源 MAC / 源 IP 属于网卡派生字段。换卡后清掉此前保存的覆盖值，
     让新网卡的默认地址生效；目的地址、端口、TTL 等与网卡无关的设置保留。 */
  function clearSourceOverrides(fields) {
    if (!fields || typeof fields !== 'object') return fields;
    Object.keys(fields).forEach(key => {
      const item = fields[key];
      if (!item || typeof item !== 'object') return;
      delete item.srcMac;
      delete item.srcIp;
    });
    return fields;
  }

  /* 表单字段 = 网卡默认值 + 数据表示 + 用户保存的覆盖值（覆盖值最后生效）。 */
  function resolveFields(defaults, saved, payloadMode) {
    return Object.assign({}, defaults || {}, { payloadMode: payloadMode || 'ASCII' }, saved || {});
  }

  const COUNT_MIN = 1;
  const COUNT_MAX = 100000;
  const INTERVAL_MIN = 50;
  const INTERVAL_MAX = 60000;

  function countValue(raw) {
    const n = toInt(raw);
    if (!Number.isFinite(n)) return 1;
    return Math.max(COUNT_MIN, Math.min(COUNT_MAX, n));
  }
  function intervalValue(raw) {
    const n = toInt(raw);
    if (!Number.isFinite(n)) return 1000;
    return Math.max(INTERVAL_MIN, Math.min(INTERVAL_MAX, n));
  }

  /* 空值不立刻报红：用户清空准备重输时提示“需要输入”比标红更合适。 */
  function countIssue(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return '请输入 1–100000 之间的整数';
    const n = toInt(text);
    if (!Number.isFinite(n) || !/^\d+$/.test(text)) return '次数必须是整数';
    if (n < COUNT_MIN || n > COUNT_MAX) return '次数需在 1–100000 之间';
    return '';
  }
  function intervalIssue(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return '请输入 50–60000 之间的整数';
    const n = toInt(text);
    if (!Number.isFinite(n) || !/^\d+$/.test(text)) return '间隔必须是整数';
    if (n < INTERVAL_MIN || n > INTERVAL_MAX) return '间隔需在 50–60000 ms 之间';
    return '';
  }

  /* 交给引擎的变化字段：非法 step/every 回落到 1，并限制在上限内。 */
  function variationFields(items) {
    return (Array.isArray(items) ? items : []).map(item => ({
      field: item.field,
      mode: item.mode === 'dec' ? 'dec' : 'inc',
      step: Math.max(1, Math.min(1000000, toInt(item.step) || 1)),
      every: Math.max(1, Math.min(100000, toInt(item.every) || 1))
    }));
  }

  function frameIssue(fields, payload, mode) {
    fields = fields || {};
    for (const key of ['srcIp', 'dstIp', 'groupIp']) {
      if (fields[key] == null || fields[key] === '') continue;
      const text = String(fields[key]).trim();
      const parts = text.split('.');
      if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
        return key + ' 必须是合法的 IPv4 地址';
      }
    }
    for (const key of ['srcMac', 'dstMac']) {
      if (fields[key] != null && fields[key] !== '' && !/^[0-9a-f]{12}$/i.test(String(fields[key]).replace(/[\s:-]/g, ''))) {
        return key + ' 必须是 6 字节十六进制 MAC 地址';
      }
    }
    const ranges = {
      srcPort: [1, 65535], dstPort: [1, 65535], ttl: [1, 255], ipProto: [0, 255],
      tos: [0, 255], ipId: [0, 65535], icmpType: [0, 255], icmpCode: [0, 255],
      icmpId: [0, 65535], icmpSeq: [0, 65535], seq: [0, 4294967295], ack: [0, 4294967295],
      window: [0, 65535], etherType: [0, 65535], igmpType: [0, 255]
    };
    for (const key of Object.keys(ranges)) {
      if (fields[key] == null || fields[key] === '') continue;
      const text = String(fields[key]).trim();
      const value = /^0x[0-9a-f]+$/i.test(text) ? parseInt(text, 16) : Number(text);
      if (!Number.isInteger(value) || value < ranges[key][0] || value > ranges[key][1]) return key + ' 超出有效范围';
    }
    if (String(mode || '').toUpperCase() === 'HEX') {
      const text = String(payload || '');
      if (/[^0-9a-f\s:-]/i.test(text) || text.replace(/[\s:-]/g, '').length % 2) return 'HEX 载荷必须由完整字节对组成';
      if (text.replace(/[\s:-]/g, '').length / 2 > 1024) return '载荷不能超过 1024 字节';
    } else if (new TextEncoder().encode(String(payload || '')).length > 1024) {
      return '载荷不能超过 1024 字节';
    }
    return '';
  }

  /* 任务状态里的 adapter 是“当前/上次发送”用的网卡，空闲快照不能回写表单选择。 */
  function adoptSendAdapter(send, sending) {
    if (!send || !send.adapter || !send.adapter.id || !sending) return '';
    return String(send.adapter.id);
  }

  /* 原始二层帧不能从回环接口发出：Npcap 的回环设备是特殊链路类型。
     回环之外的网卡都算发送候选——未连接的网卡保留在列表里并标注状态，
     既能看到接口存在，也能理解为什么发送会被引擎拒绝。 */
  function isSendCandidate(adapter) {
    if (!adapter || !adapter.id) return false;
    return adapter.type !== '回环' && String(adapter.id) !== 'lo';
  }

  /* 真正可发送还要求链路已连接；state 缺失视为未知，沿用旧行为放行。 */
  function isSendableAdapter(adapter) {
    if (!isSendCandidate(adapter)) return false;
    return adapter.state === 'up' || adapter.state == null;
  }

  function isAdapterDown(adapter) {
    return !!adapter && adapter.state != null && adapter.state !== 'up';
  }

  return {
    COUNT_MIN, COUNT_MAX, INTERVAL_MIN, INTERVAL_MAX,
    variationStateFrom,
    variationItems,
    variationPresetFields,
    clearSourceOverrides,
    resolveFields,
    countValue,
    intervalValue,
    countIssue,
    intervalIssue,
    frameIssue,
    variationFields,
    adoptSendAdapter,
    isSendCandidate,
    isSendableAdapter,
    isAdapterDown
  };
});
