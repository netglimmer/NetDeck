'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/* Saved terminal passwords are encrypted before they reach the JSON store.
   On Windows the renderer's main process injects Electron safeStorage (DPAPI),
   which ties the blob to the current user profile. Headless engine tests do not
   have safeStorage, so a per-profile AES-256-GCM key is used instead. Nothing
   here is ever sent to the renderer: only hasPassword is exposed. */
class SecretVault {
  constructor(options) {
    const opts = options || {};
    this.dir = opts.dir;
    this.safeStorage = opts.safeStorage || null;
    this.keyFile = path.join(this.dir, 'ipop-secret.key');
    this.key = null;
    this.lastError = '';
    this.keyPersisted = true;
  }

  safeAvailable() {
    try {
      return !!(this.safeStorage && this.safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  localKey() {
    if (this.key) return this.key;
    let existing = null;
    try {
      existing = fs.readFileSync(this.keyFile);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        this.lastError = (this.lastError ? this.lastError + '；' : '') +
          '密钥文件读取失败：' + (err.message || err);
      }
    }
    if (existing && existing.length === 32) {
      this.key = existing;
      return this.key;
    }
    /* 长度不对说明密钥文件损坏。直接覆盖会让以前写入的所有 local: 密码永久失效，
       而且用户只会看到“密码错误”。先备份损坏文件，并在 lastError 里说明后果。 */
    if (existing) {
      const backup = this.keyFile + '.corrupt-' + Date.now();
      try {
        fs.renameSync(this.keyFile, backup);
        this.lastError = (this.lastError ? this.lastError + '；' : '') +
          '原密钥文件损坏，已备份为 ' + backup + '；此前保存的终端密码需要重新输入';
      } catch (err) {
        this.keyPersisted = false;
        this.key = crypto.randomBytes(32);
        this.lastError = (this.lastError ? this.lastError + '；' : '') +
          '密钥文件损坏且无法备份：' + ((err && err.message) || err) + '；本次加密仅在当前运行有效';
        return this.key;
      }
    }
    const key = crypto.randomBytes(32);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.keyFile, key, { mode: 0o600 });
      this.keyPersisted = true;
    } catch (err) {
      /* 落盘失败也要继续用这把内存密钥，但必须标记出来：此时加密出来的密码
         只在这次运行有效，重启后就再也解不开。静默接受会保存出一堆永远失效的
         “密码已保存”，所以调用方需要看 keyPersisted。 */
      this.keyPersisted = false;
      this.lastError = (this.lastError ? this.lastError + '；' : '') +
        '密钥文件写入失败：' + ((err && err.message) || err);
    }
    this.key = key;
    return key;
  }

  encrypt(value) {
    const text = String(value == null ? '' : value);
    if (!text) return '';
    this.lastError = '';
    if (this.safeAvailable()) {
      try {
        return 'safe:' + this.safeStorage.encryptString(text).toString('base64');
      } catch (err) {
        /* 记下来，然后继续用本机密钥兜底。 */
        this.lastError = 'safeStorage: ' + ((err && err.message) || err);
      }
    }
    try {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', this.localKey(), iv);
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return 'local:' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    } catch (err) {
      /* 两条路径都失败时绝不静默返回空串：调用方会把“加密失败”当成“没有密码”，
         连接保存后自动登录只会一直报认证失败，用户完全不知道密码从没写进去。 */
      this.lastError = (this.lastError ? this.lastError + '；' : '') +
        'AES: ' + ((err && err.message) || err);
      return '';
    }
  }

  decrypt(blob) {
    const text = String(blob || '');
    if (!text) return '';
    this.lastError = '';
    try {
      if (text.startsWith('safe:')) {
        if (!this.safeAvailable()) {
          /* DPAPI 归属当前用户/机器：换登录账户或密钥被重置后解不开，
             这跟“没保存密码”是两回事，必须让上层能区分。 */
          this.lastError = '系统加密（DPAPI）当前不可用，无法解密该密码';
          return '';
        }
        return this.safeStorage.decryptString(Buffer.from(text.slice(5), 'base64'));
      }
      if (text.startsWith('local:')) {
        const raw = Buffer.from(text.slice(6), 'base64');
        if (raw.length < 29) {
          this.lastError = '密码密文长度异常';
          return '';
        }
        const decipher = crypto.createDecipheriv('aes-256-gcm', this.localKey(), raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
      }
      this.lastError = '无法识别的密码密文格式';
    } catch (err) {
      this.lastError = '密码解密失败：' + ((err && err.message) || err);
    }
    return '';
  }
}

module.exports = { SecretVault };
