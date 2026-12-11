'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/* Small JSON store for rules, service configuration and audit events. */
class Store {
  constructor(dir, options) {
    const opts = options || {};
    this.dir = dir;
    this.file = path.join(dir, 'ipop-real-store.json');
    this.onError = typeof opts.onError === 'function' ? opts.onError : null;
    this.lastError = '';
    this.failCount = 0;
    this.data = this.load();
  }

  defaults() {
    return {
      version: 1,
      mappings: [],
      serviceConfigs: {},
      settings: {
        defaultAdapter: null,
        captureDir: null,
        ipStack: 'v4',
        flowUnit: 'B',
        probePageSize: 10,
        closeToTray: true,
        launchAtLogin: false,
        terminal: { autoLog: false, timestamps: false, bufferLines: 1500 },
        quickCommands: []
      },
      activity: [],
      bindingContexts: {},
      sendHistory: []
    };
  }

  load() {
    const base = this.defaults();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return base;
      return {
        ...base,
        ...parsed,
        settings: { ...base.settings, ...(parsed.settings || {}) },
        mappings: Array.isArray(parsed.mappings) ? parsed.mappings : [],
        activity: Array.isArray(parsed.activity) ? parsed.activity.slice(0, 200) : [],
        bindingContexts: parsed.bindingContexts && typeof parsed.bindingContexts === 'object' ? parsed.bindingContexts : {},
        sendHistory: Array.isArray(parsed.sendHistory) ? parsed.sendHistory.slice(0, 20) : []
      };
    } catch (err) {
      /* 第一次运行没有文件是正常的（ENOENT）；真正的问题是被改写坏或权限不对，
         此时静默回落到默认值会让用户以为“配置全丢了”，所以留一条记录。 */
      if (err && err.code !== 'ENOENT' && err.code !== 'EPERM') {
        this.lastError = (err && err.message) || String(err);
        this.onError && this.onError('读取本地配置失败，已回退默认值：' + this.lastError);
      }
      return base;
    }
  }

  save() {
    let handle;
    let created = false;
    const tmp = this.file + '.' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.tmp';
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      handle = fs.openSync(tmp, 'wx', 0o600);
      created = true;
      fs.fchmodSync(handle, 0o600);
      fs.writeFileSync(handle, JSON.stringify(this.data, null, 2), 'utf8');
      fs.closeSync(handle);
      handle = null;
      fs.renameSync(tmp, this.file);
      fs.chmodSync(this.file, 0o600);
      if (this.lastError) {
        this.lastError = '';
        this.failCount = 0;
        try { this.onError && this.onError('本地配置写入已恢复正常'); } catch { }
      }
      return true;
    } catch (err) {
      if (handle) { try { fs.closeSync(handle); } catch { } }
      if (created) { try { fs.unlinkSync(tmp); } catch { } }
      /* 保存失败必须传给调用方，不能让界面显示“已保存”而重启后配置回退。
         错误通知只负责去重提示，不能覆盖原始写盘异常；内存数据保留以便重试。 */
      const message = (err && err.message) || String(err);
      this.failCount++;
      const changed = message !== this.lastError;
      this.lastError = message;
      if (changed) {
        try { this.onError && this.onError('本地配置写入失败（' + this.failCount + ' 次）：' + message); } catch { }
      }
      throw err;
    }
  }

  get(key, fallback) {
    return this.data[key] === undefined ? fallback : this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    return this.save();
  }

  update(mutator) {
    mutator(this.data);
    return this.save();
  }

  activity(entry) {
    this.data.activity.unshift(entry);
    this.data.activity = this.data.activity.slice(0, 100);
    return this.save();
  }
}

module.exports = { Store };
