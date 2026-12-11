'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { stableStringify } = require('./framing');
const {
  HKDF_HASH,
  SESSION_KEY_SIZE,
  DEVICE_IDENTITY_FILENAME
} = require('./constants');

const IDENTITY_VERSION = 1;
const MAX_IDENTITY_FILE = 64 * 1024;
const FINGERPRINT_PATTERN = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeBase64url(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new TypeError(label + ' must be canonical base64url');
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new TypeError(label + ' is not canonical base64url');
  return bytes;
}

function normalizePublicJwk(value, curve, label) {
  if (!isObject(value)) throw new TypeError(label + ' must be a JWK object');
  if (value.kty !== 'OKP') throw new TypeError(label + ' JWK kty must be OKP');
  if (value.crv !== curve) throw new TypeError(label + ' JWK curve must be ' + curve);
  if (value.d !== undefined) throw new TypeError(label + ' must not contain private key material');
  const raw = decodeBase64url(value.x, label + '.x');
  if (raw.length !== SESSION_KEY_SIZE) throw new TypeError(label + ' JWK x must encode 32 bytes');
  const jwk = { kty: 'OKP', crv: curve, x: value.x };
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    if (key.asymmetricKeyType !== curve.toLowerCase()) throw new Error('unexpected key type');
    return jwk;
  } catch (cause) {
    throw new Error('Invalid ' + label + ' JWK', { cause });
  }
}

function publicJwk(key, curve) {
  const exported = key.export({ format: 'jwk' });
  delete exported.d;
  return normalizePublicJwk(exported, curve, curve + ' public key');
}

function privateJwk(key, curve, label) {
  if (!(key instanceof crypto.KeyObject) || key.type !== 'private' || key.asymmetricKeyType !== curve.toLowerCase()) {
    throw new TypeError(label + ' must be a ' + curve + ' private KeyObject');
  }
  const exported = key.export({ format: 'jwk' });
  if (typeof exported.d !== 'string') throw new Error(label + ' JWK is missing private material');
  return exported;
}

function importPrivateJwk(value, curve, label) {
  if (!isObject(value) || value.kty !== 'OKP' || value.crv !== curve || typeof value.d !== 'string') {
    throw new TypeError(label + ' must be a ' + curve + ' private JWK');
  }
  decodeBase64url(value.d, label + '.d');
  normalizePublicJwk({ kty: value.kty, crv: value.crv, x: value.x }, curve, label);
  try {
    const key = crypto.createPrivateKey({ key: value, format: 'jwk' });
    if (key.type !== 'private' || key.asymmetricKeyType !== curve.toLowerCase()) throw new Error('unexpected key type');
    return key;
  } catch (cause) {
    throw new Error('Invalid ' + label, { cause });
  }
}

function fingerprintFor(signPublicJwk, exchangePublicJwk) {
  const digest = crypto.createHash('sha256')
    .update(stableStringify({ signPublicJwk, exchangePublicJwk }), 'utf8')
    .digest('hex');
  return digest.match(/.{2}/g).join(':').toUpperCase();
}

function parsePublicInfo(value) {
  let info = value;
  if (typeof info === 'string') {
    try {
      info = JSON.parse(info);
    } catch (cause) {
      throw new Error('Public identity info is not valid JSON', { cause });
    }
  }
  if (!isObject(info)) throw new TypeError('Public identity info must be an object');
  const signPublicJwk = normalizePublicJwk(info.signPublicJwk, 'Ed25519', 'signPublicJwk');
  const exchangePublicJwk = normalizePublicJwk(info.exchangePublicJwk, 'X25519', 'exchangePublicJwk');
  const fingerprint = fingerprintFor(signPublicJwk, exchangePublicJwk);
  if (info.fingerprint !== undefined) {
    if (typeof info.fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(info.fingerprint)) {
      throw new TypeError('fingerprint must contain 32 uppercase colon-separated hex bytes');
    }
    if (info.fingerprint !== fingerprint) throw new Error('Public identity fingerprint does not match its keys');
  }
  return { signPublicJwk, exchangePublicJwk, fingerprint };
}

function syncDirectory(dir) {
  let handle;
  try {
    handle = fs.openSync(dir, 'r');
    fs.fsyncSync(handle);
  } catch {
    /* Directory fsync is not supported on every platform/filesystem. */
  } finally {
    if (handle !== undefined) {
      try { fs.closeSync(handle); } catch { }
    }
  }
}

function atomicWriteJson(file, value) {
  const temporary = file + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, stableStringify(value) + '\n', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, file);
    fs.chmodSync(file, 0o600);
    syncDirectory(path.dirname(file));
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { }
    }
    try { fs.unlinkSync(temporary); } catch { }
    throw error;
  }
}

function validDeviceId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);
}

function requestedDeviceId(config) {
  if (typeof config === 'string') return config;
  if (!isObject(config)) return undefined;
  if (isObject(config.config)) {
    return config.deviceId !== undefined ? config.deviceId : config.config.deviceId;
  }
  return config.deviceId;
}

class DeviceIdentity {
  constructor(dataDir, config) {
    if (typeof dataDir !== 'string' || dataDir.length === 0) {
      throw new TypeError('DeviceIdentity dataDir must be a non-empty path');
    }
    this.dataDir = path.resolve(dataDir);
    this.identityPath = path.join(this.dataDir, DEVICE_IDENTITY_FILENAME);
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });

    const configuredId = requestedDeviceId(config);
    if (configuredId !== undefined && !validDeviceId(configuredId)) {
      throw new TypeError('config.deviceId must be a non-empty string of at most 128 characters');
    }

    let stored = null;
    try {
      const stat = fs.lstatSync(this.identityPath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Device identity path is not a regular file');
      if (stat.size > MAX_IDENTITY_FILE) throw new Error('Device identity file is too large');
      stored = JSON.parse(fs.readFileSync(this.identityPath, 'utf8'));
      if (!isObject(stored) || stored.version !== IDENTITY_VERSION) {
        throw new Error('Unsupported device identity file version');
      }
      this._signPrivateKey = importPrivateJwk(stored.signPrivateJwk, 'Ed25519', 'signPrivateJwk');
      this._exchangePrivateKey = importPrivateJwk(stored.exchangePrivateJwk, 'X25519', 'exchangePrivateJwk');
      const signPublicJwk = publicJwk(this._signPrivateKey, 'Ed25519');
      const exchangePublicJwk = publicJwk(this._exchangePrivateKey, 'X25519');
      const storedSign = normalizePublicJwk(stored.signPublicJwk, 'Ed25519', 'signPublicJwk');
      const storedExchange = normalizePublicJwk(stored.exchangePublicJwk, 'X25519', 'exchangePublicJwk');
      if (stableStringify(storedSign) !== stableStringify(signPublicJwk)
        || stableStringify(storedExchange) !== stableStringify(exchangePublicJwk)) {
        throw new Error('Stored public keys do not match stored private keys');
      }
      this.signPublicJwk = signPublicJwk;
      this.exchangePublicJwk = exchangePublicJwk;
      if (!validDeviceId(stored.deviceId)) throw new Error('Stored deviceId is invalid');
      this.deviceId = configuredId !== undefined ? configuredId : stored.deviceId;
      this.fingerprint = fingerprintFor(signPublicJwk, exchangePublicJwk);
      fs.chmodSync(this.identityPath, 0o600);
      if (this.deviceId !== stored.deviceId) this._persist();
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        throw new Error('Unable to load device identity: ' + (error && error.message ? error.message : String(error)), {
          cause: error
        });
      }
      const signPair = crypto.generateKeyPairSync('ed25519');
      const exchangePair = crypto.generateKeyPairSync('x25519');
      this._signPrivateKey = signPair.privateKey;
      this._exchangePrivateKey = exchangePair.privateKey;
      this.signPublicJwk = publicJwk(signPair.publicKey, 'Ed25519');
      this.exchangePublicJwk = publicJwk(exchangePair.publicKey, 'X25519');
      const publicDer = signPair.publicKey.export({ type: 'spki', format: 'der' });
      this.deviceId = configuredId !== undefined
        ? configuredId
        : crypto.createHash('sha256').update(publicDer).digest('hex').slice(0, 32);
      this.fingerprint = fingerprintFor(this.signPublicJwk, this.exchangePublicJwk);
      this._persist();
    }
  }

  _persist() {
    atomicWriteJson(this.identityPath, {
      version: IDENTITY_VERSION,
      deviceId: this.deviceId,
      signPrivateJwk: privateJwk(this._signPrivateKey, 'Ed25519', 'signPrivateJwk'),
      signPublicJwk: this.signPublicJwk,
      exchangePrivateJwk: privateJwk(this._exchangePrivateKey, 'X25519', 'exchangePrivateJwk'),
      exchangePublicJwk: this.exchangePublicJwk
    });
  }

  sign(message) {
    const signature = crypto.sign(null, Buffer.from(stableStringify(message), 'utf8'), this._signPrivateKey);
    return signature.toString('base64url');
  }

  verify(message, signature, signPublicJwk) {
    const publicKey = normalizePublicJwk(signPublicJwk, 'Ed25519', 'signPublicJwk');
    const key = crypto.createPublicKey({ key: publicKey, format: 'jwk' });
    let bytes;
    if (Buffer.isBuffer(signature) || signature instanceof Uint8Array) {
      bytes = Buffer.from(signature);
    } else {
      bytes = decodeBase64url(signature, 'signature');
    }
    if (bytes.length !== 64) return false;
    return crypto.verify(null, Buffer.from(stableStringify(message), 'utf8'), key, bytes);
  }

  deriveExchangeKey(peerExchangePublicJwk, context) {
    if (typeof context !== 'string') throw new TypeError('Key derivation context must be a string');
    const peer = normalizePublicJwk(peerExchangePublicJwk, 'X25519', 'peerExchangePublicJwk');
    const peerKey = crypto.createPublicKey({ key: peer, format: 'jwk' });
    let shared;
    try {
      shared = crypto.diffieHellman({ privateKey: this._exchangePrivateKey, publicKey: peerKey });
    } catch (cause) {
      throw new Error('X25519 key agreement failed', { cause });
    }
    if (shared.length !== SESSION_KEY_SIZE || shared.every(byte => byte === 0)) {
      throw new Error('X25519 key agreement produced an invalid shared secret');
    }
    const salt = Buffer.from(context, 'utf8');
    return Buffer.from(crypto.hkdfSync(HKDF_HASH, shared, salt, salt, SESSION_KEY_SIZE));
  }

  publicInfo() {
    return {
      signPublicJwk: { ...this.signPublicJwk },
      exchangePublicJwk: { ...this.exchangePublicJwk },
      fingerprint: this.fingerprint
    };
  }

  static parsePublicInfo(value) {
    return parsePublicInfo(value);
  }

  parsePublicInfo(value) {
    return parsePublicInfo(value);
  }

  signManifest(manifest) {
    return this.sign(manifest);
  }

  verifyManifest(manifest, signature, signPublicJwk) {
    return this.verify(manifest, signature, signPublicJwk);
  }
}

function signManifest(identity, manifest) {
  if (!(identity instanceof DeviceIdentity)) throw new TypeError('identity must be a DeviceIdentity');
  return identity.signManifest(manifest);
}

function verifyManifest(manifest, signature, signPublicJwk) {
  const publicKey = normalizePublicJwk(signPublicJwk, 'Ed25519', 'signPublicJwk');
  let bytes;
  if (Buffer.isBuffer(signature) || signature instanceof Uint8Array) {
    bytes = Buffer.from(signature);
  } else {
    bytes = decodeBase64url(signature, 'signature');
  }
  if (bytes.length !== 64) return false;
  return crypto.verify(
    null,
    Buffer.from(stableStringify(manifest), 'utf8'),
    crypto.createPublicKey({ key: publicKey, format: 'jwk' }),
    bytes
  );
}

module.exports = {
  DeviceIdentity,
  parsePublicInfo,
  signManifest,
  verifyManifest
};
