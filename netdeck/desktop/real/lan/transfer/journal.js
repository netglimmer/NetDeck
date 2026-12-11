'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { stableStringify } = require('../framing');
const {
  MAX_TRANSFER_FILES,
  MAX_TRANSFER_BYTES,
  JOURNAL_SNAPSHOT_FILENAME,
  JOURNAL_LOG_FILENAME
} = require('../constants');

const SNAPSHOT_VERSION = 1;
const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validFileId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function validOffset(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function corruption(message, file, line, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = 'TRANSFER_JOURNAL_CORRUPT';
  error.corrupt = true;
  error.file = file;
  if (line !== undefined) error.line = line;
  return error;
}

function checksumFor(previousChecksum, record) {
  return crypto.createHash('sha256')
    .update(previousChecksum + stableStringify(record), 'utf8')
    .digest('hex');
}

function syncDirectory(dir) {
  let handle;
  try {
    handle = fs.openSync(dir, 'r');
    fs.fsyncSync(handle);
  } catch {
    /* Best effort: some platforms do not allow opening/fsyncing directories. */
  } finally {
    if (handle !== undefined) {
      try { fs.closeSync(handle); } catch { }
    }
  }
}

function manifestEntries(manifest) {
  if (Array.isArray(manifest)) return manifest;
  if (manifest instanceof Map) return [...manifest.entries()];
  if (!isObject(manifest)) throw new TypeError('manifest must be an object or array');
  if (Array.isArray(manifest.files)) return manifest.files;
  return Object.entries(manifest);
}

function sizeFromEntry(entry) {
  if (isObject(entry)) {
    const size = entry.size !== undefined ? entry.size : entry.bytes;
    if (!validOffset(size)) throw new TypeError('Manifest file size must be a non-negative safe integer');
    return size;
  }
  if (!validOffset(entry)) throw new TypeError('Manifest file size must be a non-negative safe integer');
  return entry;
}

function parseManifestSizes(manifest) {
  const sizes = new Map();
  let total = 0;
  for (const entry of manifestEntries(manifest)) {
    let id;
    let value;
    if (Array.isArray(entry)) {
      id = entry[0];
      value = entry[1];
    } else if (typeof entry === 'string') {
      throw new TypeError('Manifest files must include an id and size');
    } else if (isObject(entry)) {
      id = entry.id !== undefined ? entry.id : entry.fileId;
      value = entry;
    } else {
      throw new TypeError('Invalid manifest file entry');
    }
    if (!validFileId(id)) throw new TypeError('Manifest file id must be a non-empty string');
    if (sizes.has(id)) throw new Error('Duplicate manifest file id: ' + id);
    const size = sizeFromEntry(value);
    sizes.set(id, size);
    total += size;
    if (sizes.size > MAX_TRANSFER_FILES) throw new Error('Manifest exceeds MAX_TRANSFER_FILES');
    if (total > MAX_TRANSFER_BYTES) throw new Error('Manifest exceeds MAX_TRANSFER_BYTES');
  }
  return sizes;
}

function constructorFiles(fileIds) {
  let entries;
  if (Array.isArray(fileIds) || fileIds instanceof Set) {
    entries = [...fileIds];
  } else if (isObject(fileIds) && Array.isArray(fileIds.files)) {
    entries = fileIds.files;
  } else if (fileIds instanceof Map) {
    entries = [...fileIds.entries()];
  } else {
    throw new TypeError('fileIds must be an array, Set, Map, or manifest files array');
  }
  if (entries.length > MAX_TRANSFER_FILES) throw new Error('Too many transfer files');
  const ids = [];
  const sizes = new Map();
  const seen = new Set();
  let total = 0;
  for (const entry of entries) {
    let id;
    let size;
    if (Array.isArray(entry)) {
      id = entry[0];
      size = entry[1];
    } else if (typeof entry === 'string') {
      id = entry;
    } else if (isObject(entry)) {
      id = entry.id !== undefined ? entry.id : entry.fileId;
      size = entry.size;
    } else {
      throw new TypeError('Invalid fileIds entry');
    }
    if (!validFileId(id)) throw new TypeError('fileId must be a non-empty string');
    if (seen.has(id)) throw new Error('Duplicate fileId: ' + id);
    if (size !== undefined) {
      if (!validOffset(size)) throw new TypeError('File size must be a non-negative safe integer');
      sizes.set(id, size);
      total += size;
      if (total > MAX_TRANSFER_BYTES) throw new Error('Transfer exceeds MAX_TRANSFER_BYTES');
    }
    seen.add(id);
    ids.push(id);
  }
  return { ids, sizes };
}

class TransferJournal {
  constructor(dir, fileIds) {
    if (typeof dir !== 'string' || dir.length === 0) throw new TypeError('Journal dir must be a non-empty path');
    const normalized = constructorFiles(fileIds);
    this.dir = path.resolve(dir);
    this.snapshotPath = path.join(this.dir, JOURNAL_SNAPSHOT_FILENAME);
    this.logPath = path.join(this.dir, JOURNAL_LOG_FILENAME);
    this.fileIds = Object.freeze(normalized.ids.slice());
    this._fileIdSet = new Set(this.fileIds);
    this._manifestSizes = normalized.sizes;
    this._offsets = new Map(this.fileIds.map(id => [id, 0]));
    this.seq = 0;
    this.checksum = '';
    this._logFd = undefined;
    this._writeTail = Promise.resolve();
    this._writeFailure = null;
    this._snapshotTail = Promise.resolve();
    this._closed = false;
    this._closing = false;
    this._closePromise = null;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  _assertOpen() {
    if (this._closed || this._closing) throw new Error('Transfer journal is closed');
  }

  _ensureLogFd() {
    if (this._logFd !== undefined) return;
    this._logFd = fs.openSync(this.logPath, 'a', 0o600);
    fs.fchmodSync(this._logFd, 0o600);
  }

  async _appendRecord(record) {
    this._ensureLogFd();
    const line = Buffer.from(stableStringify(record) + '\n', 'utf8');
    let written = 0;
    while (written < line.length) {
      const bytesWritten = await new Promise((resolve, reject) => {
        fs.write(this._logFd, line, written, line.length - written, null, (error, count) => {
          if (error) reject(error);
          else resolve(count);
        });
      });
      if (!bytesWritten) throw new Error('Unable to append transfer journal record');
      written += bytesWritten;
    }
  }

  record(fileId, offset) {
    return this._record(fileId, offset, false);
  }

  _record(fileId, offset, allowDecrease) {
    this._assertOpen();
    if (!this._fileIdSet.has(fileId)) throw new Error('Unknown transfer fileId: ' + fileId);
    if (!validOffset(offset)) throw new RangeError('Journal offset must be a non-negative safe integer');
    const previous = this._offsets.get(fileId);
    if (offset < previous && !allowDecrease) {
      throw new Error('Journal offset must be monotonic for ' + fileId + ' (' + offset + ' < ' + previous + ')');
    }
    const record = { seq: this.seq + 1, fileId, offset };
    record.checksum = checksumFor(this.checksum, record);

    /* The in-memory checkpoint changes synchronously so callers can immediately
       query progress; disk order is preserved by the promise tail. */
    this._offsets.set(fileId, offset);
    this.seq = record.seq;
    this.checksum = record.checksum;
    const operation = this._writeTail.then(() => this._appendRecord(record));
    this._writeTail = operation.catch(error => {
      if (!this._writeFailure) this._writeFailure = error;
    });
    return operation;
  }

  async _waitForWrites() {
    await this._writeTail;
    if (this._writeFailure) throw this._writeFailure;
  }

  async _syncLog() {
    await this._waitForWrites();
    if (this._logFd !== undefined) {
      await new Promise((resolve, reject) => {
        fs.fdatasync(this._logFd, error => error ? reject(error) : resolve());
      });
    }
  }

  async flush(options = {}) {
    this._assertOpen();
    if (!isObject(options)) throw new TypeError('flush options must be an object');
    const sync = options.sync !== false;
    if (sync) {
      await this._syncLog();
    } else {
      await this._waitForWrites();
    }
  }

  async sync() {
    this._assertOpen();
    await this._syncLog();
  }

  getOffsets() {
    return Object.fromEntries(this.fileIds.map(id => [id, this._offsets.get(id)]));
  }

  getOffset(fileId) {
    if (!this._fileIdSet.has(fileId)) throw new Error('Unknown transfer fileId: ' + fileId);
    return this._offsets.get(fileId);
  }

  total(manifest) {
    if (manifest === undefined) {
      let sum = 0;
      for (const offset of this._offsets.values()) sum += offset;
      return sum;
    }
    const sizes = parseManifestSizes(manifest);
    let sum = 0;
    for (const [id, size] of sizes) {
      const offset = this._offsets.get(id);
      if (offset !== undefined) sum += Math.min(offset, size);
    }
    return sum;
  }

  snapshot() {
    if (this._closed) return Promise.reject(new Error('Transfer journal is closed'));
    const operation = this._snapshotTail.catch(() => {}).then(() => this._writeSnapshot());
    this._snapshotTail = operation.catch(() => {});
    return operation;
  }

  async _writeSnapshot() {
    /* Do not publish a checkpoint newer than the durable log it depends on. */
    for (;;) {
      const seq = this.seq;
      await this._syncLog();
      if (this.seq === seq) break;
    }
    const value = {
      version: SNAPSHOT_VERSION,
      offsets: this.getOffsets(),
      checksum: this.checksum,
      seq: this.seq
    };
    const temporary = this.snapshotPath + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    let handle;
    try {
      handle = await fsp.open(temporary, 'wx', 0o600);
      await handle.chmod(0o600);
      await handle.writeFile(stableStringify(value) + '\n', 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fsp.rename(temporary, this.snapshotPath);
      await fsp.chmod(this.snapshotPath, 0o600);
      syncDirectory(this.dir);
      return value;
    } catch (error) {
      if (handle !== undefined) {
        try { await handle.close(); } catch { }
      }
      try { await fsp.unlink(temporary); } catch { }
      throw error;
    }
  }

  _parseSnapshot(text) {
    let value;
    try {
      value = JSON.parse(text);
    } catch (cause) {
      throw corruption('Transfer journal snapshot is not valid JSON', this.snapshotPath, undefined, cause);
    }
    if (!isObject(value) || value.version !== SNAPSHOT_VERSION || !isObject(value.offsets)
      || !validOffset(value.seq)
      || !(value.checksum === '' || CHECKSUM_PATTERN.test(value.checksum))) {
      throw corruption('Transfer journal snapshot has an invalid structure', this.snapshotPath);
    }
    if ((value.seq === 0) !== (value.checksum === '')) {
      throw corruption('Transfer journal snapshot seq/checksum are inconsistent', this.snapshotPath);
    }
    const keys = Object.keys(value.offsets);
    if (keys.length !== this.fileIds.length || keys.some(id => !this._fileIdSet.has(id))) {
      throw corruption('Transfer journal snapshot file ids do not match the manifest', this.snapshotPath);
    }
    const offsets = new Map();
    for (const id of this.fileIds) {
      const offset = value.offsets[id];
      if (!validOffset(offset)) throw corruption('Transfer journal snapshot contains an invalid offset', this.snapshotPath);
      offsets.set(id, offset);
    }
    return { seq: value.seq, checksum: value.checksum, offsets };
  }

  _parseLog(text) {
    if (text.length === 0) return { records: [], ignoredPartialLine: false };
    const newline = text.lastIndexOf('\n');
    const complete = newline < 0 ? '' : text.slice(0, newline);
    const ignoredPartialLine = newline < 0 || newline !== text.length - 1;
    const records = [];
    if (complete.length > 0) {
      const lines = complete.split('\n');
      for (let index = 0; index < lines.length; index++) {
        const lineNumber = index + 1;
        let record;
        try {
          record = JSON.parse(lines[index]);
        } catch (cause) {
          throw corruption('Transfer journal log contains invalid JSON', this.logPath, lineNumber, cause);
        }
        if (!isObject(record)
          || Object.keys(record).some(key => !['seq', 'fileId', 'offset', 'checksum'].includes(key))
          || !validOffset(record.seq) || record.seq < 1
          || !validFileId(record.fileId) || !this._fileIdSet.has(record.fileId)
          || !validOffset(record.offset) || !CHECKSUM_PATTERN.test(record.checksum)) {
          throw corruption('Transfer journal log record has an invalid structure', this.logPath, lineNumber);
        }
        records.push(record);
      }
    }
    return { records, ignoredPartialLine };
  }

  _verifyRecord(record, expectedSeq, previousChecksum, offsets) {
    if (record.seq !== expectedSeq) {
      throw corruption('Transfer journal log seq mismatch; expected ' + expectedSeq, this.logPath, record.seq);
    }
    const unsigned = { seq: record.seq, fileId: record.fileId, offset: record.offset };
    const expectedChecksum = checksumFor(previousChecksum, unsigned);
    if (record.checksum !== expectedChecksum) {
      throw corruption('Transfer journal log checksum mismatch', this.logPath, record.seq);
    }
    /* Reconcile may deliberately move an offset backwards after a .part file
       is truncated; sequence and checksum remain the integrity boundary. */
    offsets.set(record.fileId, record.offset);
    return expectedChecksum;
  }

  async load() {
    this._assertOpen();
    if (this.seq !== 0 || this._logFd !== undefined) {
      throw new Error('TransferJournal.load() must be called before recording or appending');
    }
    let snapshot = null;
    try {
      snapshot = this._parseSnapshot(await fsp.readFile(this.snapshotPath, 'utf8'));
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }

    let logBuffer = null;
    try {
      logBuffer = await fsp.readFile(this.logPath);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    const logText = logBuffer ? logBuffer.toString('utf8') : '';
    const { records, ignoredPartialLine } = this._parseLog(logText);
    const completeBytes = ignoredPartialLine && logBuffer
      ? Buffer.byteLength(logText.slice(0, logText.lastIndexOf('\n') + 1), 'utf8')
      : (logBuffer ? logBuffer.length : 0);
    let finalSeq = snapshot ? snapshot.seq : 0;
    let finalChecksum = snapshot ? snapshot.checksum : '';
    let finalOffsets = snapshot ? new Map(snapshot.offsets) : new Map(this.fileIds.map(id => [id, 0]));
    let applied = 0;

    if (records.length > 0 && records[0].seq === 1) {
      const auditOffsets = new Map(this.fileIds.map(id => [id, 0]));
      let auditChecksum = '';
      let auditSeq = 0;
      let snapshotSeen = !snapshot || snapshot.seq === 0;
      for (const record of records) {
        auditChecksum = this._verifyRecord(record, auditSeq + 1, auditChecksum, auditOffsets);
        auditSeq = record.seq;
        if (snapshot && auditSeq === snapshot.seq) {
          if (auditChecksum !== snapshot.checksum) {
            throw corruption('Transfer journal snapshot checksum does not match log', this.snapshotPath);
          }
          for (const id of this.fileIds) {
            if (auditOffsets.get(id) !== snapshot.offsets.get(id)) {
              throw corruption('Transfer journal snapshot offsets do not match log', this.snapshotPath);
            }
          }
          snapshotSeen = true;
        }
        if (!snapshot || auditSeq > snapshot.seq) applied++;
      }
      /* A snapshot may legitimately be newer than a truncated/old log. */
      if (snapshotSeen || (snapshot && auditSeq >= snapshot.seq)) {
        finalSeq = auditSeq;
        finalChecksum = auditChecksum;
        finalOffsets = auditOffsets;
      }
    } else if (records.length > 0) {
      if (!snapshot || records[0].seq !== snapshot.seq + 1) {
        throw corruption('Transfer journal log does not start at seq 1 or after the snapshot', this.logPath, records[0].seq);
      }
      const offsets = new Map(snapshot.offsets);
      let checksum = snapshot.checksum;
      let seq = snapshot.seq;
      for (const record of records) {
        checksum = this._verifyRecord(record, seq + 1, checksum, offsets);
        seq = record.seq;
        applied++;
      }
      finalSeq = seq;
      finalChecksum = checksum;
      finalOffsets = offsets;
    }

    if (ignoredPartialLine && logBuffer) {
      const handle = await fsp.open(this.logPath, 'r+');
      try {
        await handle.truncate(completeBytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    this._offsets = finalOffsets;
    this.seq = finalSeq;
    this.checksum = finalChecksum;
    return {
      ok: true,
      offsets: this.getOffsets(),
      seq: this.seq,
      checksum: this.checksum,
      recordsApplied: applied,
      ignoredPartialLine
    };
  }

  async reconcile(actualSizes, manifest) {
    this._assertOpen();
    if (manifest !== undefined) {
      for (const [id, size] of parseManifestSizes(manifest)) this._manifestSizes.set(id, size);
    }
    let entries;
    if (actualSizes instanceof Map) {
      entries = [...actualSizes.entries()];
    } else if (isObject(actualSizes)) {
      entries = Object.entries(actualSizes);
    } else {
      throw new TypeError('actualSizes must be an object or Map');
    }
    const writes = [];
    for (const [id, value] of entries) {
      if (!this._fileIdSet.has(id)) continue;
      let actual;
      let limit = this._manifestSizes.get(id);
      if (isObject(value)) {
        actual = value.actual !== undefined ? value.actual : (value.actualSize !== undefined ? value.actualSize : value.size);
        const suppliedLimit = value.manifestSize !== undefined
          ? value.manifestSize
          : (value.maxSize !== undefined ? value.maxSize : (value.fileSize !== undefined ? value.fileSize : value.limit));
        if (suppliedLimit !== undefined) {
          if (!validOffset(suppliedLimit)) throw new RangeError('Manifest size must be a non-negative safe integer');
          limit = suppliedLimit;
        }
      } else {
        actual = value;
      }
      if (!validOffset(actual)) throw new RangeError('Actual .part size must be a non-negative safe integer');
      const current = this._offsets.get(id);
      let target = actual;
      if (actual > current && limit !== undefined) {
        target = Math.min(actual, limit);
        if (target < current) throw new Error('Manifest size is smaller than the journal offset for ' + id);
      }
      if (target !== current) writes.push(this._record(id, target, true));
    }
    await this.flush({ sync: true });
    await this.snapshot();
    return this.getOffsets();
  }

  close() {
    if (this._closePromise) return this._closePromise;
    this._closing = true;
    this._closePromise = (async () => {
      try {
        await this._waitForWrites();
        if (this._logFd !== undefined) {
          await new Promise((resolve, reject) => {
            fs.fdatasync(this._logFd, error => error ? reject(error) : resolve());
          });
        }
        await this._writeSnapshot();
      } finally {
        this._closed = true;
        if (this._logFd !== undefined) {
          try { fs.closeSync(this._logFd); } catch { }
          this._logFd = undefined;
        }
      }
    })();
    return this._closePromise;
  }
}

module.exports = { TransferJournal };
