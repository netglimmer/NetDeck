'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const {
  PROTOCOL_VERSION, CHUNK_SIZE, MAX_HEADER, MAX_TRANSFER_FILES,
  MAX_TRANSFER_BYTES
} = require('../constants');
const {
  stableStringify, manifestHash, createSessionKey, deriveSessionKey,
  sealFrame, writePlainFrame, openFrameCiphertext, FrameReader
} = require('../framing');
const { parsePublicInfo } = require('../identity');
const { TransferJournal } = require('./journal');

const RECORD_FILENAME = 'record.json';
const MAX_CONCURRENT_TRANSFERS = 8;
const ASK_TIMEOUT_MS = 5 * 60 * 1000;
const RETRY_DELAYS = [1000, 2000, 4000, 8000, 16000];
const CONNECT_TIMEOUT_MS = 5000;
const ACK_TIMEOUT_MS = 60000;
const TERMINAL = new Set(['complete', 'cancelled', 'expired']);
const MAX_PENDING_RECEIVE_OFFERS = 64;
const MAX_PENDING_OFFERS_PER_PEER = 8;

function targetKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function exists(value) {
  try { fs.lstatSync(value); return true; } catch { return false; }
}

function normalizeAddress(value) {
  let text = String(value || '').split('%')[0];
  if (text.startsWith('::ffff:')) text = text.slice(7);
  return text;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function reservedWindowsName(value) {
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value);
}

function safeRel(value) {
  let text = String(value == null ? '' : value).replace(/\\/g, '/');
  if (!text || /[\u0000-\u001f\u007f]/.test(text) || text.startsWith('/') ||
      /^[A-Za-z]:/.test(text)) throw new Error('非法的文件路径');
  const parts = text.split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[. ]$/.test(part) || reservedWindowsName(part)) {
      throw new Error('非法的文件路径');
    }
    out.push(part.replace(/[<>:"|?*]/g, '_'));
  }
  const clean = out.join('/');
  if (clean.includes('\0')) throw new Error('非法的文件路径');
  return clean;
}

function safeName(value, fallback) {
  let text = String(value == null ? '' : value).replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').trim();
  if (!text || text === '.' || text === '..' || /[. ]$/.test(text) || reservedWindowsName(text)) text = fallback;
  return text.slice(0, 240);
}

function validSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function publicJwk(value, curve) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.kty !== 'OKP' ||
      value.crv !== curve || typeof value.x !== 'string' || value.d !== undefined) {
    throw new Error('联系人公钥无效');
  }
  try {
    const key = crypto.createPublicKey({ key: value, format: 'jwk' });
    if (key.asymmetricKeyType !== curve.toLowerCase()) throw new Error('unexpected key type');
  } catch {
    throw new Error('联系人公钥无效');
  }
  return value;
}

function offsetsObject(value) {
  if (value instanceof Map) return Object.fromEntries(value);
  return value && typeof value === 'object' ? value : {};
}

function encodeOffsets(files, offsets) {
  const payload = Buffer.alloc(files.length * 40);
  files.forEach((file, index) => {
    Buffer.from(file.id, 'hex').copy(payload, index * 40);
    payload.writeBigUInt64BE(BigInt(offsets[file.id] || 0), index * 40 + 32);
  });
  return payload;
}

function decodeOffsets(files, payload) {
  if (!Buffer.isBuffer(payload) || payload.length !== files.length * 40) throw new Error('READY offsets 载荷长度无效');
  const offsets = {};
  files.forEach((file, index) => {
    if (!payload.subarray(index * 40, index * 40 + 32).equals(Buffer.from(file.id, 'hex'))) {
      throw new Error('READY offsets fileId 不匹配');
    }
    const value = payload.readBigUInt64BE(index * 40 + 32);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('READY offset 越界');
    offsets[file.id] = Number(value);
  });
  return offsets;
}

function makeReader(socket) {
  /* framing has exposed both an instance and a static reader during development;
     accepting either keeps the manager independent of that implementation detail. */
  if (FrameReader && typeof FrameReader.readFrames === 'function') {
    return FrameReader.readFrames(socket);
  }
  const reader = new FrameReader({ maxHeader: MAX_HEADER, maxPayload: CHUNK_SIZE });
  return reader.readFrames(socket);
}

async function nextFrame(iterator) {
  const result = await iterator.next();
  if (result.done) throw new Error('连接已关闭');
  return result.value;
}

async function nextDecodedFrame(iterator, key) {
  const frame = await nextFrame(iterator);
  const header = frame.header;
  const payload = frame.payload;
  const declared = header.length;
  if (declared === undefined) {
    if (payload.length === 0) return frame;
    if (payload.length !== 12 + 16) throw new Error('加密帧载荷长度无效');
  } else {
    if (payload.length === declared) return frame;
    if (payload.length !== declared + 12 + 16) throw new Error('加密帧载荷长度无效');
  }
  return {
    header,
    payload: openFrameCiphertext(key, header, payload.subarray(0, 12), payload.subarray(12))
  };
}

async function hashFile(filePath, expectedSize) {
  const stat = await fsp.lstat(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('源文件不是普通文件');
  if (Number.isSafeInteger(expectedSize) && stat.size !== expectedSize) {
    throw new Error('源文件大小已变化');
  }
  const hash = crypto.createHash('sha256');
  let size = 0;
  const handle = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  if (size !== stat.size) throw new Error('源文件在读取时发生变化');
  return { sha256: hash.digest('hex'), size, mtimeMs: stat.mtimeMs, ino: stat.ino };
}

function frameType(frame) {
  return String((frame && frame.header && frame.header.type) || '').toUpperCase();
}

class TransferManager extends EventEmitter {
  constructor({ dataDir, identity, getContact, receiveBaseDir, localAddress }) {
    super();
    if (!dataDir || !identity) throw new Error('TransferManager 需要 dataDir 和 identity');
    this.dataDir = path.resolve(dataDir);
    this.rootDir = path.join(this.dataDir, 'transfers-v2');
    this.identity = identity;
    this.getContact = typeof getContact === 'function' ? getContact : () => null;
    this.receiveBaseDir = typeof receiveBaseDir === 'function' ? receiveBaseDir : () => path.join(this.dataDir, 'inbox');
    this.localAddress = typeof localAddress === 'function' ? localAddress : () => '';
    this.transfers = new Map();
    this.persistTails = new WeakMap();
    this.reservedTargets = new Map();
    this.activeSockets = new Map();
    this.socketHandlers = new Set();
    this.retryTimers = new Map();
    this.stopped = false;
    this.logFile = path.join(this.rootDir, 'manager.log');
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.rootDir, 0o700); } catch {}
    try {
      const fd = fs.openSync(this.logFile, 'a', 0o600);
      fs.closeSync(fd);
      fs.chmodSync(this.logFile, 0o600);
    } catch {}
    this.ready = this._restore();
  }

  _log(message, error) {
    const line = JSON.stringify({ at: new Date().toISOString(), message: String(message || ''), error: error ? String(error.message || error) : '' }) + '\n';
    fsp.appendFile(this.logFile, line, { mode: 0o600 }).catch(() => {});
  }

  _assertFingerprint(fingerprint, signPublicJwk, exchangePublicJwk) {
    let parsed;
    try {
      parsed = parsePublicInfo({ signPublicJwk, exchangePublicJwk });
    } catch {
      throw new Error('发送方公钥无效');
    }
    if (String(fingerprint) !== parsed.fingerprint) throw new Error('发送方指纹与公钥不一致');
  }

  _signedMaterial(task) {
    return {
      transferId: task.transferId,
      manifestHash: task.manifestHash,
      ephemeralPublicJwk: task.ephemeralPublicJwk,
      receiverFingerprint: task.receiverFingerprint,
      senderFingerprint: task.senderFingerprint
    };
  }

  _context(task) {
    return 'netdeck-lan-v2|' + task.transferId + '|' + task.manifestHash + '|' +
      task.senderFingerprint + '|' + task.receiverFingerprint;
  }

  _manifest(files, rootName, isFolder) {
    const publicFiles = files.map(file => ({
      id: file.id, name: file.name, size: file.size, sha256: file.sha256
    }));
    return {
      rootName,
      isFolder: !!isFolder,
      files: publicFiles,
      totalSize: publicFiles.reduce((sum, file) => sum + file.size, 0),
      manifestHash: manifestHash({ rootName, isFolder: !!isFolder, files: publicFiles })
    };
  }

  _validateManifest(rootName, isFolder, inputFiles, totalSize, expectedHash) {
    if (!Array.isArray(inputFiles) || inputFiles.length > MAX_TRANSFER_FILES) {
      throw new Error('文件数量超过 ' + MAX_TRANSFER_FILES + ' 个');
    }
    if (!isFolder && inputFiles.length !== 1) throw new Error('单文件清单无效');
    const seen = new Set();
    const cleanSeen = new Set();
    const files = inputFiles.map(input => {
      if (!input || typeof input !== 'object') throw new Error('文件清单无效');
      const name = safeRel(input.name);
      if (cleanSeen.has(name)) throw new Error('文件路径重复');
      cleanSeen.add(name);
      const cleanName = name.replace(/[<>:"|?*]/g, '_');
      if (seen.has(cleanName)) throw new Error('文件路径清洗后重复');
      seen.add(cleanName);
      if (typeof input.id !== 'string' || !/^[a-f0-9]{64}$/.test(input.id)) throw new Error('fileId 无效');
      if (!Number.isSafeInteger(input.size) || input.size < 0) throw new Error('文件大小无效');
      if (!validSha(input.sha256)) throw new Error('文件 SHA256 无效');
      return { id: input.id, name, size: input.size, sha256: input.sha256 };
    });
    const names = files.map(file => file.name).sort();
    for (let i = 1; i < names.length; i += 1) {
      if (names[i].startsWith(names[i - 1] + '/')) throw new Error('文件路径冲突');
    }
    const ids = new Set(files.map(file => file.id));
    if (ids.size !== files.length) throw new Error('fileId 重复');
    const manifest = this._manifest(files, rootName, isFolder);
    if (!Number.isSafeInteger(totalSize) || totalSize !== manifest.totalSize || totalSize > MAX_TRANSFER_BYTES) {
      throw new Error('文件总大小超过 8 GB 或与清单不一致');
    }
    if (!validSha(expectedHash) || expectedHash !== manifest.manifestHash) throw new Error('manifestHash 不匹配');
    return files;
  }

  async _collectSource(filePath) {
    const sourcePath = path.resolve(String(filePath || ''));
    if (!sourcePath) throw new Error('未选择文件');
    this._assertNoSymlinkParents(sourcePath);
    const rootStat = await fsp.lstat(sourcePath);
    if (rootStat.isSymbolicLink()) throw new Error('拒绝传输符号链接');
    const isFolder = rootStat.isDirectory();
    if (!isFolder && !rootStat.isFile()) throw new Error('只能传输普通文件或文件夹');
    const rootName = safeName(path.basename(sourcePath), isFolder ? 'folder' : 'file');
    const files = [];
    const names = new Set();
    let totalSize = 0;
    const walk = async (absolute, relative) => {
      const stat = await fsp.lstat(absolute);
      if (stat.isSymbolicLink()) throw new Error('拒绝传输符号链接');
      if (stat.isDirectory()) {
        const entries = await fsp.readdir(absolute);
        entries.sort((a, b) => a.localeCompare(b));
        for (const entry of entries) await walk(path.join(absolute, entry), relative ? relative + '/' + entry : entry);
        return;
      }
      if (!stat.isFile()) throw new Error('只能传输普通文件');
      if (files.length >= MAX_TRANSFER_FILES) throw new Error('文件数量超过 ' + MAX_TRANSFER_FILES + ' 个');
      if (totalSize + stat.size > MAX_TRANSFER_BYTES) throw new Error('文件总大小超过 8 GB');
      const cleanName = safeRel(relative || rootName);
      if (names.has(cleanName)) throw new Error('文件路径清洗后重复');
      names.add(cleanName);
      const snapshot = await hashFile(absolute, stat.size);
      if (snapshot.size !== stat.size) throw new Error('源文件在扫描时发生变化');
      totalSize += snapshot.size;
      files.push({
        id: sha256('netdeck-lan-v2-file|' + cleanName),
        name: cleanName,
        size: snapshot.size,
        sha256: snapshot.sha256,
        abs: absolute,
        mtimeMs: snapshot.mtimeMs,
        ino: snapshot.ino
      });
    };
    await walk(sourcePath, '');
    const manifest = this._manifest(files, rootName, isFolder);
    return { sourcePath, rootName, isFolder, files, totalSize, manifestHash: manifest.manifestHash };
  }

  _recordDir(transferId) {
    return path.join(this.rootDir, transferId);
  }

  async _atomicRecord(task) {
    const dir = this._recordDir(task.transferId);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const record = {
      version: 1,
      transferId: task.transferId,
      direction: task.direction,
      status: task.status,
      rootName: task.rootName,
      isFolder: task.isFolder,
      files: task.files,
      totalSize: task.totalSize,
      manifestHash: task.manifestHash,
      ephemeralPublicJwk: task.ephemeralPublicJwk,
      ephemeralPrivateJwk: task.ephemeralPrivateJwk,
      signature: task.signature,
      senderFingerprint: task.senderFingerprint,
      receiverFingerprint: task.receiverFingerprint,
      peer: task.peer,
      sourcePath: task.sourcePath,
      saveBase: task.saveBase,
      savePath: task.savePath,
      saveRoot: task.saveRoot,
      staging: task.staging,
      journalDir: task.journalDir,
      peerDataPort: task.peerDataPort,
      epoch: task.epoch || 0,
      askedAt: task.askedAt,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      completedAt: task.completedAt,
      attempts: task.attempts || 0,
      error: task.error || '',
      pauseSource: task.pauseSource || '',
      transferred: task.transferred || 0,
      offsets: task.offsets || {}
    };
    const temp = path.join(dir, '.record-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.tmp');
    const handle = await fsp.open(temp, 'wx', 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(JSON.stringify(record, null, 2), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(temp, path.join(dir, RECORD_FILENAME));
    await fsp.chmod(path.join(dir, RECORD_FILENAME), 0o600);
    let dirHandle;
    try {
      dirHandle = await fsp.open(dir, fs.constants.O_RDONLY);
      await dirHandle.sync();
    } catch {
    } finally {
      if (dirHandle) await dirHandle.close().catch(() => {});
    }
  }

  async _persist(task) {
    const previous = this.persistTails.get(task) || Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      task.updatedAt = Date.now();
      await this._atomicRecord(task);
      this.emit('transfer-state', this._card(task));
    });
    this.persistTails.set(task, operation.catch(() => {}));
    return operation;
  }

  async _ensureJournal(task) {
    if (task.journal) return task.journal;
    const journal = new TransferJournal(task.journalDir, task.files);
    await journal.load();
    const actualSizes = {};
    const journalOffsets = journal.getOffsets();
    const truncations = [];
    for (const file of task.files) {
      if (task.direction === 'receive') {
        let size = 0;
        const filePath = this._fileTarget(task, file);
        try {
          const stat = await fsp.lstat(filePath);
          if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('staging 文件不是普通文件');
          size = stat.size;
        } catch (error) {
          if (!error || error.code !== 'ENOENT') throw error;
        }
        const confirmed = Math.min(journalOffsets[file.id] || 0, file.size);
        actualSizes[file.id] = { actual: Math.min(size, confirmed), manifestSize: file.size };
        if (size > confirmed) truncations.push({ filePath, size: confirmed });
      } else {
        /* A complete source file is not proof that its bytes were sent. */
        actualSizes[file.id] = { actual: journalOffsets[file.id] || 0, manifestSize: file.size };
      }
    }
    const offsets = await journal.reconcile(actualSizes, task.files);
    for (const item of truncations) {
      const handle = await fsp.open(item.filePath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
      try {
        await handle.truncate(item.size);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    task.offsets = offsetsObject(offsets);
    task.journal = journal;
    task.transferred = this._offsetTotal(task);
    return journal;
  }

  _offsetTotal(task) {
    return task.files.reduce((sum, file) => sum + Math.max(0, Number(task.offsets && task.offsets[file.id]) || 0), 0);
  }

  _normalizeLoadedOffsets(task) {
    const raw = offsetsObject(task.offsets);
    task.offsets = {};
    for (const file of task.files) {
      const value = Number(raw[file.id]);
      task.offsets[file.id] = Number.isSafeInteger(value) && value >= 0 ? Math.min(value, file.size) : 0;
    }
    task.transferred = this._offsetTotal(task);
  }

  async _restore() {
    let entries = [];
    try { entries = await fsp.readdir(this.rootDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const dir = path.join(this.rootDir, entry.name);
      try {
        const stat = await fsp.lstat(path.join(dir, RECORD_FILENAME));
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 16 * 1024 * 1024) continue;
        const record = JSON.parse(await fsp.readFile(path.join(dir, RECORD_FILENAME), 'utf8'));
        if (record.transferId !== entry.name || !['send', 'receive'].includes(record.direction)) continue;
        if (!Array.isArray(record.files) || record.files.length > MAX_TRANSFER_FILES) continue;
        const task = Object.assign({}, record, {
          dir,
          journalDir: record.journalDir || path.join(dir, 'journal'),
          peer: record.peer || {},
          offsets: record.offsets || {},
          socket: null,
          retryTimer: null,
          running: false,
          pauseRequested: false,
          runId: 0,
          lastProgressAt: Date.now(),
          lastProgressBytes: Number(record.transferred) || 0,
          lastEmit: 0
        });
        this._normalizeLoadedOffsets(task);
        if (task.status === 'expired') {
          await fsp.rm(dir, { recursive: true, force: true });
          continue;
        }
        if (task.direction === 'receive' && task.status === 'asked') {
          const peerKey = String(task.senderFingerprint || (task.peer && task.peer.ip) || '');
          const pending = [...this.transfers.values()].filter(item => item.direction === 'receive' && item.status === 'asked');
          if (pending.length >= MAX_PENDING_RECEIVE_OFFERS ||
              pending.filter(item => String(item.senderFingerprint || (item.peer && item.peer.ip) || '') === peerKey).length >= MAX_PENDING_OFFERS_PER_PEER) {
            await fsp.rm(dir, { recursive: true, force: true });
            continue;
          }
        }
        if (task.status === 'transferring' || (task.status === 'accepted' && task.direction === 'send')) {
          task.status = 'interrupted';
        }
        this.transfers.set(task.transferId, task);
        let published = false;
        if (task.direction === 'receive' && !TERMINAL.has(task.status)) {
          try { published = await this._recoverPublishedReceive(task); }
          catch (error) { this._log('校验已发布接收任务失败 ' + task.transferId, error); }
        }
        if (published) {
          await this._cleanupJournal(task).catch(() => {});
          this._releaseReservation(task);
          this._log('恢复已发布的接收任务 ' + task.transferId);
          continue;
        }
        if (!TERMINAL.has(task.status) && !['asked', 'complete', 'cancelled', 'expired'].includes(task.status)) {
          try { await this._ensureJournal(task); } catch (error) { this._log('恢复 journal 失败', error); }
        }
        if (task.direction === 'receive' && task.saveRoot && !TERMINAL.has(task.status)) this._reserve(task);
        this._log('恢复传输 ' + task.transferId + ' ' + task.status);
      } catch (error) {
        this._log('跳过损坏的传输记录 ' + entry.name, error);
      }
    }
  }

  async createSend({ contact, filePath } = {}) {
    await this.ready;
    if (this.stopped) throw new Error('传输管理器已停止');
    if (!contact || !contact.exchangePublicJwk || !contact.signPublicJwk || !contact.fingerprint) {
      throw new Error('联系人缺少 exchangePublicJwk/signPublicJwk/fingerprint');
    }
    publicJwk(contact.exchangePublicJwk, 'X25519');
    publicJwk(contact.signPublicJwk, 'Ed25519');
    this._assertFingerprint(contact.fingerprint, contact.signPublicJwk, contact.exchangePublicJwk);
    const collected = await this._collectSource(filePath);
    const now = Date.now();
    const transferId = crypto.randomUUID();
    const ephemeral = crypto.generateKeyPairSync('x25519');
    const ephemeralPublicJwk = ephemeral.publicKey.export({ format: 'jwk' });
    const ephemeralPrivateJwk = ephemeral.privateKey.export({ format: 'jwk' });
    const peer = {
      ip: String(contact.ip || ''),
      addresses: Array.isArray(contact.addresses) ? contact.addresses.map(item => typeof item === 'string' ? item : item && item.ip).filter(Boolean) : [],
      username: contact.username || contact.name || contact.ip || '',
      controlPort: Number(contact.controlPort) || 0,
      dataPort: Number(contact.dataPort) || 0,
      exchangePublicJwk: contact.exchangePublicJwk,
      signPublicJwk: contact.signPublicJwk,
      fingerprint: contact.fingerprint
    };
    const task = {
      transferId,
      direction: 'send',
      status: 'asked',
      rootName: collected.rootName,
      isFolder: collected.isFolder,
      files: collected.files,
      totalSize: collected.totalSize,
      manifestHash: collected.manifestHash,
      sourcePath: collected.sourcePath,
      ephemeralPublicJwk,
      ephemeralPrivateJwk,
      senderFingerprint: String(this.identity.fingerprint || ''),
      receiverFingerprint: String(contact.fingerprint),
      signature: '',
      peer,
      dir: this._recordDir(transferId),
      journalDir: path.join(this._recordDir(transferId), 'journal'),
      offsets: Object.fromEntries(collected.files.map(file => [file.id, 0])),
      transferred: 0,
      askedAt: now,
      createdAt: now,
      updatedAt: now,
      epoch: 0,
      attempts: 0,
      error: '',
      journal: null,
      socket: null,
      retryTimer: null,
      running: false,
      pauseRequested: false,
      runId: 0,
      lastProgressAt: now,
      lastProgressBytes: 0,
      lastEmit: 0
    };
    const signed = this._signedMaterial(task);
    task.signature = this.identity.sign(signed);
    if (!task.signature) throw new Error('设备签名失败');
    this.transfers.set(transferId, task);
    await this._persist(task);
    await this._ensureJournal(task);
    this._log('创建发送任务 ' + transferId);
    const offer = this._offer(task);
    const summary = {
      ok: true, transferId, isFolder: task.isFolder, fileName: task.rootName,
      fileSize: task.totalSize, fileCount: task.files.length, protocol: PROTOCOL_VERSION
    };
    return { transferId, offer, summary };
  }

  _offer(task) {
    return Object.assign({}, this._manifest(task.files, task.rootName, task.isFolder), {
      protocol: PROTOCOL_VERSION,
      transferId: task.transferId,
      ephemeralPublicJwk: task.ephemeralPublicJwk,
      signature: task.signature,
      senderFingerprint: task.senderFingerprint
    });
  }

  async retryOffer(transferId) {
    await this.ready;
    const task = this.transfers.get(String(transferId));
    if (!task || task.direction !== 'send' || task.status !== 'asked') {
      throw new Error('发送请求不存在或已处理');
    }
    task.askedAt = Date.now();
    task.error = '';
    await this._persist(task);
    return this._offer(task);
  }

  async receiveOffer(message, options) {
    await this.ready;
    if (!message || Number(message.protocol) !== PROTOCOL_VERSION) throw new Error('不支持的传输协议');
    const transferId = String(message.transferId || '');
    if (!transferId || transferId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(transferId)) throw new Error('transferId 无效');
    const rootName = safeName(message.rootName || message.fileName, message.isFolder ? 'folder' : 'file');
    const isFolder = !!message.isFolder;
    publicJwk(message.ephemeralPublicJwk, 'X25519');
    publicJwk(message.signPublicJwk, 'Ed25519');
    const senderFingerprint = String(message.senderFingerprint || message.fingerprint || '');
    this._assertFingerprint(senderFingerprint, message.signPublicJwk, message.exchangePublicJwk);
    const existing = this.transfers.get(transferId);
    if (existing) {
      if (existing.direction !== 'receive' || existing.senderFingerprint !== senderFingerprint ||
          existing.manifestHash !== message.manifestHash) {
        throw new Error('transferId 已被其他传输使用');
      }
      return this.get(transferId);
    }
    if (!net.isIP(normalizeAddress(message.from_ip))) throw new Error('发送方地址无效');
    const peerIP = normalizeAddress(message.from_ip);
    const pending = [...this.transfers.values()].filter(task => task.direction === 'receive' && task.status === 'asked');
    if (pending.length >= MAX_PENDING_RECEIVE_OFFERS) throw new Error('待处理文件请求过多，请先处理已有请求');
    if (pending.filter(task => task.peer && normalizeAddress(task.peer.ip) === peerIP).length >= MAX_PENDING_OFFERS_PER_PEER) {
      throw new Error('该发送方的待处理文件请求过多');
    }
    const files = this._validateManifest(rootName, isFolder, message.files, Number(message.totalSize), message.manifestHash);
    if (!isFolder && files[0].name !== rootName) {
      files[0].name = rootName;
      if (manifestHash({ rootName, isFolder, files: files.map(({ id, name, size, sha256 }) => ({ id, name, size, sha256 })) }) !== message.manifestHash) {
        throw new Error('manifestHash 不匹配');
      }
    }
    const signed = {
      transferId,
      manifestHash: message.manifestHash,
      ephemeralPublicJwk: message.ephemeralPublicJwk,
      receiverFingerprint: String(this.identity.fingerprint || ''),
      senderFingerprint
    };
    let verified = false;
    try {
      verified = await this.identity.verify(signed, message.signature, message.signPublicJwk);
    } catch {}
    if (!verified) throw new Error('发送方签名验证失败');
    const now = Date.now();
    const dir = this._recordDir(transferId);
    const task = {
      transferId,
      direction: 'receive',
      status: 'asked',
      rootName,
      isFolder,
      files,
      totalSize: files.reduce((sum, file) => sum + file.size, 0),
      manifestHash: message.manifestHash,
      ephemeralPublicJwk: message.ephemeralPublicJwk,
      ephemeralPrivateJwk: null,
      signature: message.signature,
      senderFingerprint,
      receiverFingerprint: String(this.identity.fingerprint || ''),
      peer: {
        ip: peerIP,
        addresses: [peerIP, ...(Array.isArray(message.addresses) ? message.addresses.map(normalizeAddress) : [])].filter(Boolean),
        username: message.from_user || message.username || message.from_ip,
        controlPort: Number(message.controlPort) || 0,
        dataPort: Number(message.dataPort) || 0,
        exchangePublicJwk: message.exchangePublicJwk,
        signPublicJwk: message.signPublicJwk,
        fingerprint: senderFingerprint
      },
      dir,
      journalDir: path.join(dir, 'journal'),
      offsets: Object.fromEntries(files.map(file => [file.id, 0])),
      transferred: 0,
      askedAt: now,
      createdAt: now,
      updatedAt: now,
      epoch: 0,
      attempts: 0,
      error: '',
      journal: null,
      socket: null,
      retryTimer: null,
      running: false,
      pauseRequested: false,
      runId: 0,
      lastProgressAt: now,
      lastProgressBytes: 0,
      lastEmit: 0
    };
    this.transfers.set(transferId, task);
    await this._persist(task);
    this._log('收到发送请求 ' + transferId);
    if (!(options && options.autoAccept)) {
      this.emit('file-request', {
        transferId,
        contactIP: task.peer.ip,
        from_ip: task.peer.ip,
        from_user: task.peer.username,
        fileName: rootName,
        fileSize: task.totalSize,
        fileCount: files.length,
        isFolder,
        fileHash: task.manifestHash,
        files: files.map(file => ({ name: file.name, size: file.size, sha256: file.sha256, id: file.id })),
        protocol: PROTOCOL_VERSION,
        senderFingerprint,
        peerFingerprint: senderFingerprint
      });
    }
    return this.get(transferId);
  }

  _reserve(task) {
    const fileKeys = task.files.map(file => targetKey(this._fileTarget(task, file))).sort();
    for (let i = 1; i < fileKeys.length; i += 1) {
      if (fileKeys[i] === fileKeys[i - 1] || fileKeys[i].startsWith(fileKeys[i - 1] + path.sep)) {
        throw new Error('传输清单中的目标路径冲突');
      }
    }
    const keys = [...new Set([...fileKeys, targetKey(task.saveRoot)])];
    for (const key of keys) {
      if (this.reservedTargets.has(key) && this.reservedTargets.get(key) !== task.transferId) {
        throw new Error('目标正被另一传输使用');
      }
    }
    task.reservedTargets = keys;
    for (const key of keys) this.reservedTargets.set(key, task.transferId);
  }

  _releaseReservation(task) {
    for (const key of task.reservedTargets || []) {
      if (this.reservedTargets.get(key) === task.transferId) this.reservedTargets.delete(key);
    }
    task.reservedTargets = [];
  }

  _assertNoSymlinkParents(absolute) {
    const parsed = path.parse(absolute);
    let current = parsed.root;
    const parts = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
    for (let i = 0; i < parts.length; i += 1) {
      current = path.join(current, parts[i]);
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) throw new Error('接收路径包含符号链接');
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
    }
  }

  _baseForSavePath(savePath) {
    const explicit = String(savePath || '').trim();
    let base = path.resolve(explicit || this.receiveBaseDir());
    if (!exists(base)) {
      if (!explicit || /[\\/]$/.test(explicit)) {
        fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      } else {
        fs.mkdirSync(path.dirname(base), { recursive: true, mode: 0o700 });
      }
    }
    this._assertNoSymlinkParents(base);
    let stat;
    try { stat = fs.lstatSync(base); } catch { stat = null; }
    if (stat && stat.isDirectory()) return fs.realpathSync(base);
    const parent = fs.realpathSync(path.dirname(base));
    this._assertNoSymlinkParents(parent);
    return parent;
  }

  _fileTarget(task, file) {
    if (!task.isFolder) return task.staging;
    const root = path.resolve(task.staging);
    const target = path.resolve(root, ...file.name.split('/'));
    const relative = path.relative(root, target);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('非法的文件路径');
    }
    return target;
  }

  async _prepareStaging(task, base, saveRoot, staging) {
    this._assertNoSymlinkParents(base);
    this._assertNoSymlinkParents(path.dirname(saveRoot));
    this._assertNoSymlinkParents(path.dirname(staging));
    if (exists(saveRoot)) throw new Error('目标已存在或包含符号链接，拒绝覆盖');
    if (exists(staging)) throw new Error('staging 已存在，拒绝覆盖');
    if (task.isFolder) {
      await fsp.mkdir(staging, { mode: 0o700 });
    } else {
      const fd = await fsp.open(staging, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      await fd.close();
    }
    task.saveBase = base;
    task.saveRoot = saveRoot;
    task.staging = staging;
    task.savePath = base;
    try {
      this._reserve(task);
      if (task.isFolder) {
        for (const file of task.files) {
          const target = this._fileTarget(task, file);
          await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          this._assertNoSymlinkParents(path.dirname(target));
          const fd = await fsp.open(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
          await fd.close();
        }
      }
    } catch (error) {
      this._releaseReservation(task);
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async acceptReceive(transferId, savePath) {
    await this.ready;
    const task = this.transfers.get(String(transferId));
    if (!task || task.direction !== 'receive') throw new Error('接收传输不存在');
    if (task.status !== 'asked') throw new Error('该传输已处理');
    const base = this._baseForSavePath(savePath);
    let saveRoot;
    let staging;
    if (task.isFolder) {
      saveRoot = path.join(base, task.rootName);
      staging = path.join(base, '.' + task.rootName + '.netdeck-' + task.transferId + '.part');
    } else {
      const explicit = String(savePath || '').trim();
      const trailing = /[\\/]$/.test(explicit);
      let directory = false;
      if (!explicit || trailing) directory = true;
      else {
        try { directory = fs.lstatSync(path.resolve(explicit)).isDirectory(); } catch {}
      }
      saveRoot = directory ? path.join(base, task.rootName) : path.join(base, path.basename(path.resolve(explicit)));
      staging = path.join(path.dirname(saveRoot), '.' + path.basename(saveRoot) + '.netdeck-' + task.transferId + '.part');
    }
    const rel = path.relative(base, saveRoot);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('接收路径逃逸保存目录');
    try {
      await this._prepareStaging(task, base, saveRoot, staging);
      task.status = 'accepted';
      task.epoch = (task.epoch || 0) + 1;
      task.updatedAt = Date.now();
      task.lastProgressAt = task.updatedAt;
      task.lastProgressBytes = task.transferred || 0;
      await this._ensureJournal(task);
      await this._persist(task);
      this._log('接受接收任务 ' + task.transferId);
      return { ok: true, transferId: task.transferId, savePath: saveRoot, dataPort: 0 };
    } catch (error) {
      task.status = 'failed';
      task.error = error.message;
      this._log('创建接收 staging 失败', error);
      await this._persist(task).catch(() => {});
      this.emit('file-error', Object.assign(this._card(task), { error: error.message }));
      throw error;
    }
  }

  _peerMatches(task, socket) {
    const remote = normalizeAddress(socket.remoteAddress);
    const allowed = new Set([task.peer.ip, ...(task.peer.addresses || [])].map(normalizeAddress).filter(Boolean));
    return !!remote && allowed.has(remote);
  }

  handleSocket(socket) {
    const operation = this._handleSocket(socket);
    this.socketHandlers.add(operation);
    operation.then(
      () => this.socketHandlers.delete(operation),
      () => this.socketHandlers.delete(operation)
    );
    return operation;
  }

  async _handleSocket(socket) {
    await this.ready;
    if (this.stopped || this.activeSockets.size >= MAX_CONCURRENT_TRANSFERS) {
      socket.destroy();
      return;
    }
    this.activeSockets.set(socket, null);
    socket.on('error', () => {});
    socket.setNoDelay(true);
    const handshakeTimer = setTimeout(() => socket.destroy(new Error('OPEN 握手超时')), 15000);
    const iterator = makeReader(socket);
    let task = null;
    let opened = false;
    try {
      const first = await nextFrame(iterator);
      if (frameType(first) !== 'OPEN' || first.payload.length !== 0) throw new Error('首个帧必须是 OPEN');
      const open = first.header;
      if (Number(open.protocol) !== PROTOCOL_VERSION) throw new Error('OPEN 协议版本无效');
      const transferId = String(open.transferId || '');
      task = this.transfers.get(transferId);
      if (!task || task.direction !== 'receive' || !['accepted', 'transferring', 'interrupted', 'complete'].includes(task.status)) {
        throw new Error('传输不存在或尚未接受');
      }
      if (!this._peerMatches(task, socket)) throw new Error('数据连接来源与发送方不一致');
      if (!Number.isSafeInteger(open.epoch) || open.epoch !== task.epoch) throw new Error('OPEN epoch 无效');
      if (open.manifestHash !== task.manifestHash || stableStringify(open.ephemeralPublicJwk) !== stableStringify(task.ephemeralPublicJwk) ||
          open.senderFingerprint !== task.senderFingerprint) throw new Error('OPEN 与已签名清单不一致');
      const verified = await this.identity.verify(this._signedMaterial(task), open.signature, task.peer.signPublicJwk);
      if (!verified) throw new Error('OPEN 签名验证失败');
      if (task.socket || task.running) throw new Error('该传输已有活动连接');
      const receiverPrivateKey = this.identity.exchangePrivateKey || this.identity.exchangePrivateJwk ||
        this.identity.privateExchangeKey || this.identity._exchangePrivateKey;
      const key = deriveSessionKey(receiverPrivateKey, open.ephemeralPublicJwk, this._context(task));
      if (!key) throw new Error('会话密钥派生失败');
      task.socket = socket;
      task.runId = (task.runId || 0) + 1;
      const runId = task.runId;
      this.activeSockets.set(socket, transferId);
      opened = true;
      clearTimeout(handshakeTimer);
      const alreadyComplete = task.status === 'complete';
      task.pauseRequested = false;
      if (!alreadyComplete) {
        task.status = 'transferring';
        task.error = '';
        task.lastProgressAt = Date.now();
        task.lastProgressBytes = task.transferred || 0;
        await this._ensureJournal(task);
        await this._persist(task);
      }
      const offsets = {};
      for (const file of task.files) offsets[file.id] = task.offsets[file.id] || 0;
      const readyHeader = { v: PROTOCOL_VERSION, type: 'READY', transferId, epoch: task.epoch, count: task.files.length };
      if (JSON.stringify(offsets).length < MAX_HEADER - 1024) readyHeader.offsets = offsets;
      await sealFrame(socket, key, readyHeader, encodeOffsets(task.files, offsets));
      if (alreadyComplete) {
        await sealFrame(socket, key, { v: PROTOCOL_VERSION, type: 'FINALIZE_ACK', transferId, epoch: task.epoch, ok: true });
        socket.end();
        return;
      }
      await this._receiveLoop(task, socket, iterator, key, runId);
    } catch (error) {
      if (task && opened && !TERMINAL.has(task.status) && task.status !== 'paused') {
        await this._interrupt(task, error);
      } else if (!task) {
        this._log('拒绝数据连接', error);
      }
      socket.destroy();
    } finally {
      clearTimeout(handshakeTimer);
      this.activeSockets.delete(socket);
      if (task && task.socket === socket) task.socket = null;
      if (opened && task && !task.running && task.status === 'transferring' && !task.pauseRequested) {
        this._interrupt(task, new Error('数据连接已关闭')).catch(() => {});
      }
      if (typeof iterator.return === 'function') iterator.return().catch(() => {});
    }
  }

  async _receiveLoop(task, socket, iterator, key, runId) {
    task.running = true;
    try {
      for (;;) {
        if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) return;
        const frame = await nextDecodedFrame(iterator, key);
        if (task.runId !== runId) return;
        const header = frame.header;
        const type = frameType(frame);
        if (header.transferId !== task.transferId || header.epoch !== task.epoch) throw new Error('加密帧传输标识不匹配');
        if (type === 'DATA') {
          await this._receiveData(task, socket, key, header, frame.payload, runId);
          if (task.pauseRequested || task.runId !== runId) return;
        } else if (type === 'FINALIZE') {
          if (frame.payload.length !== 0) throw new Error('FINALIZE 载荷无效');
          await this._finalizeReceive(task, socket, key, runId);
          return;
        } else {
          throw new Error('未知的加密帧类型');
        }
      }
    } finally {
      task.running = false;
    }
  }

  async _receiveData(task, socket, key, header, payload, runId) {
    if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) return;
    const file = task.files.find(item => item.id === header.fileId);
    if (!file) throw new Error('DATA fileId 无效');
    const offset = header.offset;
    const length = header.length;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 ||
        length < 0 || length > CHUNK_SIZE || length !== payload.length || offset + length > file.size) {
      throw new Error('DATA offset/length 越界 (' + offset + ',' + length + ',' + payload.length + ',' + file.size + ')');
    }
    const current = task.offsets[file.id] || 0;
    if (offset + length <= current) {
      await sealFrame(socket, key, { v: PROTOCOL_VERSION, type: 'OFFSET_ACK', transferId: task.transferId, epoch: task.epoch, fileId: file.id, offset, length });
      return;
    }
    if (offset !== current) throw new Error('DATA 乱序或与确认偏移不一致');
    const target = this._fileTarget(task, file);
    this._assertNoSymlinkParents(path.dirname(target));
    const stat = await fsp.lstat(target);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('staging 文件不是普通文件');
    if (stat.size < current || stat.size > file.size) throw new Error('staging 大小与 journal 不一致');
    const handle = await fsp.open(target, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
    try {
      if (length) await handle.write(payload, 0, length, offset);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) return;
    task.offsets[file.id] = offset + length;
    await task.journal.record(file.id, offset + length);
    await task.journal.flush({ sync: true });
    task.transferred = this._offsetTotal(task);
    await sealFrame(socket, key, { v: PROTOCOL_VERSION, type: 'OFFSET_ACK', transferId: task.transferId, epoch: task.epoch, fileId: file.id, offset, length });
    this._progress(task);
  }

  async _assertFileTree(root, files) {
    const expected = new Set(files.map(file => file.name.split('/').join(path.sep)));
    const found = new Set();
    const walk = async directory => {
      const entries = await fsp.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        const stat = await fsp.lstat(absolute);
        if (stat.isSymbolicLink()) throw new Error('接收目录包含符号链接');
        if (stat.isDirectory()) {
          await walk(absolute);
        } else if (stat.isFile()) {
          found.add(path.relative(root, absolute));
        } else {
          throw new Error('接收目录包含非普通文件');
        }
      }
    };
    await walk(root);
    if (found.size !== expected.size || [...found].some(name => !expected.has(name))) {
      throw new Error('接收目录文件与传输清单不一致');
    }
  }

  async _assertStagingTree(task) {
    if (task.isFolder) await this._assertFileTree(task.staging, task.files);
  }

  async _recoverPublishedReceive(task) {
    if (!task.saveRoot || !task.staging || exists(task.staging)) return false;
    this._assertNoSymlinkParents(path.dirname(task.saveRoot));
    let stat;
    try { stat = await fsp.lstat(task.saveRoot); } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      throw error;
    }
    if (stat.isSymbolicLink() || (task.isFolder ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error('已发布接收路径不是普通文件或目录');
    }
    if (task.isFolder) await this._assertFileTree(task.saveRoot, task.files);
    for (const file of task.files) {
      const target = task.isFolder ? path.join(task.saveRoot, ...file.name.split('/')) : task.saveRoot;
      this._assertNoSymlinkParents(path.dirname(target));
      const snapshot = await hashFile(target, file.size);
      if (snapshot.sha256 !== file.sha256) throw new Error('已发布接收文件 SHA256 校验失败');
    }
    for (const file of task.files) task.offsets[file.id] = file.size;
    task.transferred = task.totalSize;
    task.status = 'complete';
    task.error = '';
    task.completedAt = task.completedAt || Date.now();
    await this._persist(task);
    return true;
  }

  async _finalizeReceive(task, socket, key, runId) {
    if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) return;
    if (task.finalizePromise) return task.finalizePromise;
    task.finalizePromise = (async () => {
      await this._assertStagingTree(task);
      for (const file of task.files) {
        const target = this._fileTarget(task, file);
        this._assertNoSymlinkParents(path.dirname(target));
        const snapshot = await hashFile(target, file.size);
        if (snapshot.sha256 !== file.sha256 || (task.offsets[file.id] || 0) !== file.size) {
          throw new Error('接收文件 SHA256 校验失败');
        }
      }
      this._assertNoSymlinkParents(path.dirname(task.saveRoot));
      if (exists(task.saveRoot)) throw new Error('目标已存在，拒绝覆盖');
      if (!exists(task.staging)) throw new Error('staging 已丢失');
      if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) return;
      await fsp.rename(task.staging, task.saveRoot);
      if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) {
        await fsp.rename(task.saveRoot, task.staging);
        return;
      }
      /* 目录 fsync 是"尽力而为"：Windows 上目录句柄能 open 成功，但 fsync 一定失败。
         早先 close() 和 sync() 挤在同一个 try 里、外面套空 catch，异常一抛 close 就被跳过，
         每完成一次接收漏一个 fd（Node 在 GC 时打 DEP0137 警告，2.9.11 实机验收抓到 fd 6/7）。
         关闭挪进 finally，同步失败仍然只是忽略。 */
      let parent;
      try {
        parent = await fsp.open(path.dirname(task.saveRoot), fs.constants.O_RDONLY);
        await parent.sync();
      } catch {
      } finally {
        if (parent) await parent.close().catch(() => {});
      }
      task.status = 'complete';
      task.error = '';
      task.completedAt = Date.now();
      task.transferred = task.totalSize;
      await this._persist(task);
      await sealFrame(socket, key, { v: PROTOCOL_VERSION, type: 'FINALIZE_ACK', transferId: task.transferId, epoch: task.epoch, ok: true });
      await this._cleanupJournal(task);
      this._releaseReservation(task);
      this._progress(task, true);
      this.emit('file-complete', this._completion(task));
      this._log('接收完成 ' + task.transferId);
      socket.end();
    })();
    try {
      await task.finalizePromise;
    } finally {
      task.finalizePromise = null;
    }
  }

  async _cleanupJournal(task) {
    if (task.journal) {
      try { await task.journal.close(); } catch {}
      task.journal = null;
    }
    await fsp.rm(task.journalDir, { recursive: true, force: true });
  }

  _completion(task) {
    return Object.assign(this._card(task), {
      verified: true,
      files: task.files.map(file => ({ name: file.name, size: file.size, sha256: file.sha256, ok: true }))
    });
  }

  async handleAccept(transferId, message) {
    await this.ready;
    const task = this.transfers.get(String(transferId));
    if (!task || task.direction !== 'send' || task.status !== 'asked') throw new Error('发送任务不存在或已处理');
    const port = Number(message && message.dataPort);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('接收方 dataPort 无效');
    task.peerDataPort = port;
    task.status = 'accepted';
    task.epoch = (task.epoch || 0) + 1;
    task.attempts = 0;
    task.error = '';
    task.pauseRequested = false;
    if (message && message.exchangePublicJwk) {
      publicJwk(message.exchangePublicJwk, 'X25519');
      if (task.peer.fingerprint) this._assertFingerprint(task.peer.fingerprint, message.signPublicJwk || task.peer.signPublicJwk, message.exchangePublicJwk);
      task.peer.exchangePublicJwk = message.exchangePublicJwk;
    }
    await this._persist(task);
    this.startSend(transferId);
  }

  _contactPeer(task) {
    let contact = null;
    try { contact = this.getContact(task.peer.ip || task.transferId); } catch {}
    if (!contact) return task.peer;
    return {
      ...task.peer,
      ip: contact.ip || task.peer.ip,
      addresses: Array.isArray(contact.addresses) ? contact.addresses.map(item => typeof item === 'string' ? item : item && item.ip).filter(Boolean) : task.peer.addresses,
      username: contact.username || contact.name || task.peer.username,
      dataPort: Number(contact.dataPort) || task.peer.dataPort,
      controlPort: Number(contact.controlPort) || task.peer.controlPort,
      exchangePublicJwk: contact.exchangePublicJwk || task.peer.exchangePublicJwk,
      signPublicJwk: contact.signPublicJwk || task.peer.signPublicJwk,
      fingerprint: contact.fingerprint || task.peer.fingerprint
    };
  }

  _addresses(task) {
    const peer = this._contactPeer(task);
    const port = Number(task.peerDataPort || peer.dataPort || ((Number(peer.controlPort) || 2425) + 2));
    const values = [peer.ip, ...(peer.addresses || [])];
    const out = [];
    const seen = new Set();
    for (const value of values) {
      const address = normalizeAddress(typeof value === 'string' ? value : value && value.ip);
      if (!address || seen.has(address)) continue;
      seen.add(address);
      out.push({ host: address, port });
    }
    return out;
  }

  startSend(transferId) {
    const task = this.transfers.get(String(transferId));
    if (!task || task.direction !== 'send') throw new Error('发送任务不存在');
    if (!['accepted', 'interrupted', 'paused', 'failed'].includes(task.status)) return Promise.resolve();
    if (task.running || task.retryTimer) return Promise.resolve();
    if (this.stopped) return Promise.resolve();
    task.pauseRequested = false;
    const promise = this._sendTask(task).catch(error => {
      this._log('发送任务结束 ' + task.transferId, error);
    });
    task.sendPromise = promise;
    return promise;
  }

  async _connect(task) {
    const addresses = this._addresses(task);
    if (!addresses.length) throw new Error('接收方地址不可用');
    let lastError = null;
    for (const address of addresses.slice(0, 64)) {
      if (task.pauseRequested || TERMINAL.has(task.status)) throw new Error('传输已停止');
      const socket = net.createConnection({
        host: address.host,
        port: address.port,
        localAddress: this.localAddress() || undefined
      });
      socket.on('error', () => {});
      socket.setNoDelay(true);
      task.socket = socket;
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('连接超时')), CONNECT_TIMEOUT_MS);
          socket.once('connect', () => { clearTimeout(timer); resolve(); });
          socket.once('error', error => { clearTimeout(timer); reject(error); });
          socket.once('close', () => { clearTimeout(timer); reject(new Error('连接已关闭')); });
        });
        return socket;
      } catch (error) {
        lastError = error;
        socket.destroy();
        if (task.socket === socket) task.socket = null;
      }
    }
    throw lastError || new Error('无法连接接收方');
  }

  async _sendTask(task) {
    if (task.running) return;
    task.running = true;
    task.runId = (task.runId || 0) + 1;
    const runId = task.runId;
    let socket = null;
    let unexpected = false;
    let sendError = null;
    try {
      task.attempts = (task.attempts || 0) + 1;
      task.status = 'transferring';
      task.error = '';
      task.pauseRequested = false;
      task.lastProgressAt = Date.now();
      task.lastProgressBytes = task.transferred || 0;
      await this._ensureJournal(task);
      await this._verifySources(task);
      await this._persist(task);
      socket = await this._connect(task);
      if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) return;
      const privateKey = crypto.createPrivateKey({ key: task.ephemeralPrivateJwk, format: 'jwk' });
      const key = createSessionKey(privateKey, task.peer.exchangePublicJwk, this._context(task));
      await writePlainFrame(socket, {
        v: PROTOCOL_VERSION,
        type: 'OPEN', protocol: PROTOCOL_VERSION, transferId: task.transferId,
        epoch: task.epoch, manifestHash: task.manifestHash,
        ephemeralPublicJwk: task.ephemeralPublicJwk, signature: task.signature,
        senderFingerprint: task.senderFingerprint
      });
      const iterator = makeReader(socket);
      const ready = await nextDecodedFrame(iterator, key);
      if (frameType(ready) !== 'READY' || ready.header.transferId !== task.transferId || ready.header.epoch !== task.epoch) {
        throw new Error('接收方 READY 无效');
      }
      const offsets = decodeOffsets(task.files, ready.payload);
      if (ready.header.count !== task.files.length) throw new Error('READY offsets 数量无效');
      if (ready.header.offsets !== undefined && stableStringify(offsetsObject(ready.header.offsets)) !== stableStringify(offsets)) {
        throw new Error('READY offsets 头部与加密载荷不一致');
      }
      for (const file of task.files) {
        const value = Number(offsets[file.id]);
        if (!Number.isSafeInteger(value) || value < 0 || value > file.size) throw new Error('READY offset 越界');
        if (value < (task.offsets[file.id] || 0)) throw new Error('READY offset 回退');
        task.offsets[file.id] = value;
      }
      task.transferred = this._offsetTotal(task);
      await this._persist(task);
      for (const file of task.files) {
        while ((task.offsets[file.id] || 0) < file.size) {
          if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) return;
          await this._sendChunk(task, socket, key, file, iterator, runId);
        }
      }
      if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) return;
      await this._verifySources(task);
      await sealFrame(socket, key, { v: PROTOCOL_VERSION, type: 'FINALIZE', transferId: task.transferId, epoch: task.epoch });
      const ack = await nextDecodedFrame(iterator, key);
      if (frameType(ack) !== 'FINALIZE_ACK' || ack.header.transferId !== task.transferId ||
          ack.header.epoch !== task.epoch || ack.header.ok !== true) throw new Error('接收方完成确认无效');
      for (const file of task.files) task.offsets[file.id] = file.size;
      task.transferred = task.totalSize;
      task.status = 'complete';
      task.error = '';
      task.completedAt = Date.now();
      await this._persist(task);
      await this._cleanupJournal(task);
      this._progress(task, true);
      this.emit('file-complete', this._completion(task));
      this._log('发送完成 ' + task.transferId);
      socket.end();
    } catch (error) {
      sendError = error;
      unexpected = !TERMINAL.has(task.status) && task.status !== 'paused' && task.status !== 'failed';
      throw error;
    } finally {
      task.running = false;
      if (socket) socket.destroy();
      if (task.socket === socket) task.socket = null;
      if (unexpected) await this._interrupt(task, sendError || new Error('传输连接中断'));
    }
  }

  async _verifySources(task) {
    for (const file of task.files) {
      const snapshot = await hashFile(file.abs, file.size);
      if (snapshot.sha256 !== file.sha256) {
        const error = new Error('源文件 SHA256 已变化，拒绝续传');
        task.status = 'failed';
        task.error = error.message;
        await this._persist(task);
        this.emit('file-error', Object.assign(this._card(task), { error: error.message }));
        throw error;
      }
      file.mtimeMs = snapshot.mtimeMs;
      file.ino = snapshot.ino;
    }
  }

  async _sendChunk(task, socket, key, file, iterator, runId) {
    if (task.pauseRequested || task.runId !== runId || TERMINAL.has(task.status)) return;
    const offset = task.offsets[file.id] || 0;
    const length = Math.min(CHUNK_SIZE, file.size - offset);
    const stat = await fsp.lstat(file.abs);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== file.size ||
        (Number.isSafeInteger(file.ino) && stat.ino !== file.ino) ||
        (Number.isFinite(file.mtimeMs) && stat.mtimeMs !== file.mtimeMs)) {
      throw new Error('源文件在传输过程中发生变化');
    }
    const handle = await fsp.open(file.abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let payload;
    try {
      payload = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(payload, read, length - read, offset + read);
        if (!bytesRead) throw new Error('源文件读取提前结束');
        read += bytesRead;
      }
    } finally {
      await handle.close();
    }
    await sealFrame(socket, key, { v: PROTOCOL_VERSION, type: 'DATA', transferId: task.transferId, epoch: task.epoch, fileId: file.id, offset, length }, payload);
    const response = await this._nextWithTimeout(iterator, key, ACK_TIMEOUT_MS);
    if (task.runId !== runId || task.pauseRequested || TERMINAL.has(task.status)) return;
    if (frameType(response) !== 'OFFSET_ACK' || response.header.transferId !== task.transferId ||
        response.header.epoch !== task.epoch || response.header.fileId !== file.id ||
        response.header.offset !== offset || Number(response.header.length || 0) !== 0) {
      throw new Error('OFFSET_ACK 不匹配 (' + stableStringify(response.header) + ')');
    }
    task.offsets[file.id] = offset + length;
    await task.journal.record(file.id, offset + length);
    await task.journal.flush({ sync: true });
    task.transferred = this._offsetTotal(task);
    this._progress(task);
    if (task.pauseRequested) socket.destroy();
  }

  async _nextWithTimeout(iterator, key, timeout) {
    let timer;
    try {
      return await Promise.race([
        nextDecodedFrame(iterator, key),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('等待确认超时')), timeout); })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async _interrupt(task, error) {
    if (TERMINAL.has(task.status) || task.status === 'paused' || task.status === 'failed') return;
    task.status = 'interrupted';
    task.error = String(error && error.message || error || '传输连接中断');
    task.running = false;
    if (task.socket) task.socket.destroy();
    await this._persist(task);
    this.emit('file-error', Object.assign(this._card(task), { error: task.error, recoverable: true }));
    this._log('传输中断 ' + task.transferId, error);
    if (task.direction === 'send' && !this.stopped) this._scheduleRetry(task);
  }

  _scheduleRetry(task) {
    if (this.retryTimers.has(task.transferId) || task.status !== 'interrupted' || task.direction !== 'send') return;
    if ((task.attempts || 0) > RETRY_DELAYS.length) return;
    const delay = RETRY_DELAYS[Math.max(0, (task.attempts || 1) - 1)];
    const timer = setTimeout(() => {
      this.retryTimers.delete(task.transferId);
      task.retryTimer = null;
      if (task.status !== 'interrupted' || this.stopped) return;
      this.startSend(task.transferId);
    }, delay);
    timer.unref();
    task.retryTimer = timer;
    this.retryTimers.set(task.transferId, timer);
    this._log('将在 ' + delay + 'ms 后续传 ' + task.transferId);
  }

  pause(transferId) {
    const task = this.transfers.get(String(transferId));
    if (!task) throw new Error('传输不存在');
    if (TERMINAL.has(task.status)) return { ok: true, transferId: task.transferId };
    task.pauseRequested = true;
    task.pauseSource = 'local';
    task.status = 'paused';
    task.runId = (task.runId || 0) + 1;
    task.updatedAt = Date.now();
    if (task.retryTimer) clearTimeout(task.retryTimer);
    this.retryTimers.delete(task.transferId);
    task.retryTimer = null;
    if (task.socket) task.socket.destroy();
    this._persist(task).then(() => {
      this.emit('pause-request', { transferId: task.transferId, peer: task.peer });
    }).catch(() => {});
    this._progress(task, true);
    return { ok: true, transferId: task.transferId };
  }

  async pauseFromPeer(transferId) {
    await this.ready;
    const task = this.transfers.get(String(transferId));
    if (!task || task.direction !== 'send' || TERMINAL.has(task.status)) return;
    if (task.retryTimer) clearTimeout(task.retryTimer);
    this.retryTimers.delete(task.transferId);
    task.retryTimer = null;
    task.pauseRequested = true;
    task.pauseSource = 'peer';
    task.status = 'paused';
    task.runId = (task.runId || 0) + 1;
    task.updatedAt = Date.now();
    if (task.socket) task.socket.destroy();
    await this._persist(task);
    this._progress(task, true);
  }

  resume(transferId) {
    const task = this.transfers.get(String(transferId));
    if (!task) throw new Error('传输不存在');
    if (task.status !== 'paused') throw new Error('只有已暂停的传输可以恢复');
    task.pauseRequested = false;
    task.pauseSource = '';
    task.status = 'accepted';
    task.error = '';
    this._persist(task).then(() => {
      if (task.direction === 'send') this.startSend(task.transferId);
      else this.emit('resume-request', { transferId: task.transferId, peer: task.peer });
    }).catch(() => {});
    return { ok: true, transferId: task.transferId };
  }

  async resumeFromPeer(transferId) {
    await this.ready;
    const task = this.transfers.get(String(transferId));
    if (!task || task.direction !== 'send' || TERMINAL.has(task.status)) return;
    if (task.pauseSource === 'local' || (task.running && !task.pauseRequested)) return;
    if (task.retryTimer) clearTimeout(task.retryTimer);
    this.retryTimers.delete(task.transferId);
    task.retryTimer = null;
    task.attempts = 0;
    task.pauseRequested = false;
    task.pauseSource = '';
    task.error = '';
    task.status = 'accepted';
    await this._persist(task);
    this.startSend(task.transferId);
  }

  retry(transferId) {
    const task = this.transfers.get(String(transferId));
    if (!task) throw new Error('传输不存在');
    if (!['interrupted', 'paused', 'failed'].includes(task.status)) throw new Error('当前状态不可重试');
    if (task.direction === 'receive' && (!task.staging || !task.saveRoot)) {
      throw new Error('接收任务没有可恢复的 staging');
    }
    if (task.retryTimer) clearTimeout(task.retryTimer);
    this.retryTimers.delete(task.transferId);
    task.retryTimer = null;
    task.attempts = 0;
    task.pauseRequested = false;
    task.pauseSource = '';
    task.error = '';
    task.status = 'accepted';
    this._persist(task).then(() => {
      if (task.direction === 'send') this.startSend(task.transferId);
      else this.emit('resume-request', { transferId: task.transferId, peer: task.peer });
    }).catch(() => {});
    return { ok: true, transferId: task.transferId };
  }

  async cancel(transferId, { remote = false, reason = '' } = {}) {
    await this.ready;
    const task = this.transfers.get(String(transferId));
    if (!task) return { ok: false, error: '传输不存在' };
    if (task.finalizePromise) {
      try { await task.finalizePromise; } catch {}
    }
    if (TERMINAL.has(task.status)) return { ok: true, transferId: task.transferId };
    if (task.retryTimer) clearTimeout(task.retryTimer);
    this.retryTimers.delete(task.transferId);
    task.retryTimer = null;
    task.pauseRequested = true;
    task.status = 'cancelled';
    task.error = reason || (remote ? '对方取消了传输' : '传输已取消');
    task.runId = (task.runId || 0) + 1;
    if (task.socket) task.socket.destroy();
    if (task.direction === 'receive' && task.staging) {
      await fsp.rm(task.staging, { recursive: true, force: true });
    }
    await this._cleanupJournal(task);
    this._releaseReservation(task);
    await this._persist(task);
    if (remote) this.emit('file-error', this._card(task));
    this._log('取消传输 ' + task.transferId + (remote ? '（远端）' : ''));
    return { ok: true, transferId: task.transferId };
  }

  _card(task) {
    const transferred = Math.min(task.totalSize, task.transferred || this._offsetTotal(task));
    const now = Date.now();
    const elapsed = Math.max(1, now - (task.lastProgressAt || now));
    const bytes = Math.max(0, transferred - (task.lastProgressBytes || 0));
    const active = ['accepted', 'transferring', 'interrupted'].includes(task.status);
    const speed = active ? Math.round(bytes * 1000 / elapsed) : 0;
    const remaining = Math.max(0, task.totalSize - transferred);
    const percent = task.totalSize > 0 ? Math.min(100, Math.round(transferred * 10000 / task.totalSize) / 100) : (task.status === 'complete' ? 100 : 0);
    const complete = task.status === 'complete';
    const canOpenFile = complete && (task.direction === 'send' ? !!task.sourcePath && !task.isFolder : !!task.saveRoot && !task.isFolder);
    const canOpenDirectory = complete && (task.direction === 'send' ? !!task.sourcePath : !!task.saveRoot);
    return {
      transferId: task.transferId,
      direction: task.direction,
      type: task.direction,
      fileName: task.rootName,
      isFolder: task.isFolder,
      fileCount: task.files.length,
      totalSize: task.totalSize,
      transferred,
      total: task.totalSize,
      percent,
      speed,
      etaSeconds: active && speed > 0 ? Math.ceil(remaining / speed) : null,
      status: task.status,
      error: task.error || '',
      pauseSource: task.pauseSource || '',
      recoverable: ['interrupted', 'paused', 'failed'].includes(task.status),
      canPause: ['accepted', 'transferring', 'interrupted'].includes(task.status),
      canResume: task.status === 'paused',
      canCancel: !TERMINAL.has(task.status),
      canRetry: ['interrupted', 'failed'].includes(task.status) || (task.direction === 'send' && task.status === 'asked'),
      canOpen: canOpenFile || canOpenDirectory,
      canOpenFile,
      canOpenDirectory,
      contactIP: (task.peer && task.peer.ip) || '',
      peerName: (task.peer && task.peer.username) || '',
      peerFingerprint: task.direction === 'send' ? task.receiverFingerprint || '' : task.senderFingerprint || '',
      sourcePath: task.direction === 'send' ? task.sourcePath || '' : '',
      savedPath: task.direction === 'receive' ? task.saveRoot || '' : '',
      updatedAt: task.updatedAt || task.createdAt || now,
      protocol: PROTOCOL_VERSION
    };
  }

  get(transferId) {
    const task = this.transfers.get(String(transferId));
    if (!task) return null;
    return Object.assign(this._card(task), {
      peer: task.peer,
      files: task.files.map(file => ({ id: file.id, name: file.name, size: file.size, sha256: file.sha256 })),
      rootName: task.rootName,
      manifestHash: task.manifestHash,
      senderFingerprint: task.senderFingerprint,
      receiverFingerprint: task.receiverFingerprint,
      epoch: task.epoch || 0,
      offsets: Object.assign({}, task.offsets)
    });
  }

  list() {
    return [...this.transfers.values()]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(task => this._card(task));
  }

  resolveOpenPath(transferId, kind) {
    const task = this.transfers.get(String(transferId));
    if (!task || task.status !== 'complete') throw new Error('只有已完成的传输可以打开');
    if (kind !== 'file' && kind !== 'directory') throw new Error('无效的打开目标');
    let target;
    if (task.direction === 'send') {
      target = kind === 'directory' && !task.isFolder ? path.dirname(task.sourcePath) : task.sourcePath;
    } else if (kind === 'file') {
      if (task.isFolder) throw new Error('文件夹传输没有单个文件');
      target = task.saveRoot;
    } else {
      target = task.isFolder ? task.saveRoot : path.dirname(task.saveRoot);
    }
    if (!target) throw new Error('传输路径不存在');
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || (kind === 'file' ? !stat.isFile() : !stat.isDirectory())) {
      throw new Error('传输路径类型已变化，拒绝打开');
    }
    return target;
  }

  _progress(task, force = false) {
    const now = Date.now();
    const transferred = Math.min(task.totalSize, task.transferred || 0);
    const elapsed = Math.max(1, now - (task.lastProgressAt || now));
    const speed = task.status === 'paused' ? 0 : Math.max(0, Math.round((transferred - (task.lastProgressBytes || 0)) * 1000 / elapsed));
    if (!force && task.lastEmit && now - task.lastEmit < 150) return;
    task.lastEmit = now;
    task.lastProgressAt = now;
    task.lastProgressBytes = transferred;
    const percent = task.totalSize > 0 ? Math.min(100, Math.round(transferred * 10000 / task.totalSize) / 100) : (task.status === 'complete' ? 100 : 0);
    this.emit('file-progress', Object.assign(this._card(task), {
      transferred,
      received: task.direction === 'receive' ? transferred : 0,
      sent: task.direction === 'send' ? transferred : 0,
      total: task.totalSize,
      percent,
      speed,
      etaSeconds: speed > 0 && ['accepted', 'transferring', 'interrupted'].includes(task.status)
        ? Math.ceil(Math.max(0, task.totalSize - transferred) / speed)
        : null,
      bytesPerSecond: speed,
      speedText: speed >= 1024 * 1024 ? (speed / 1024 / 1024).toFixed(1) + ' MB/s' : (speed / 1024).toFixed(1) + ' KB/s'
    }));
  }

  async sweepAskedTransfers() {
    const now = Date.now();
    for (const task of [...this.transfers.values()]) {
      if (task.status !== 'asked' || now - (task.askedAt || now) < ASK_TIMEOUT_MS) continue;
      task.status = 'expired';
      task.error = '文件请求已超时';
      task.updatedAt = now;
      if (task.retryTimer) clearTimeout(task.retryTimer);
      this.retryTimers.delete(task.transferId);
      task.retryTimer = null;
      await this._cleanupJournal(task);
      this._releaseReservation(task);
      await fsp.rm(task.dir, { recursive: true, force: true });
      this.transfers.delete(task.transferId);
      this.emit('file-error', this._card(task));
      this.emit('offer-expired', { transferId: task.transferId, direction: task.direction, peer: task.peer });
      this._log('文件请求已超时并清理 ' + task.transferId);
    }
  }

  async start() {
    if (this._stopPromise) await this._stopPromise;
    this.stopped = false;
    await this.ready;
    for (const task of this.transfers.values()) {
      if (task.status === 'accepted' || (task.direction === 'receive' && task.status === 'interrupted')) {
        task.pauseRequested = false;
        if (task.direction === 'receive' && task.status === 'interrupted') task.status = 'accepted';
      }
      if (task.direction === 'send' && task.status === 'interrupted' && !task.running) {
        this._scheduleRetry(task);
      }
    }
  }

  async stop() {
    if (this._stopPromise) return this._stopPromise;
    this.stopped = true;
    this._stopPromise = (async () => {
      await this.ready;
      for (const timer of this.retryTimers.values()) clearTimeout(timer);
      this.retryTimers.clear();
      for (const task of this.transfers.values()) {
        task.retryTimer = null;
        task.pauseRequested = true;
        task.pauseSource = 'service';
        task.runId = (task.runId || 0) + 1;
        if (task.socket) task.socket.destroy();
      }
      const pending = [...this.socketHandlers];
      for (const task of this.transfers.values()) {
        if (task.sendPromise) pending.push(task.sendPromise);
      }
      await Promise.allSettled(pending);
      for (const task of this.transfers.values()) {
        task.socket = null;
        if (['transferring', 'accepted', 'interrupted'].includes(task.status)) {
          task.status = task.direction === 'send' ? 'interrupted' : 'accepted';
          task.error = '传输管理器已停止';
        }
        if (task.journal) {
          try { await task.journal.flush({ sync: true }); } catch {}
          try { await task.journal.close(); } catch {}
          task.journal = null;
        }
        try { await this._persist(task); } catch {}
      }
      for (const socket of this.activeSockets.keys()) socket.destroy();
      this.activeSockets.clear();
    })();
    try { await this._stopPromise; } finally { this._stopPromise = null; }
  }

  async shutdown() {
    await this.stop();
    await this.ready;
  }
}

module.exports = { TransferManager, safeRel, MAX_PENDING_RECEIVE_OFFERS, MAX_PENDING_OFFERS_PER_PEER };
