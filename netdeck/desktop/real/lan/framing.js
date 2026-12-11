'use strict';

const crypto = require('node:crypto');
const {
  PROTOCOL_VERSION,
  CHUNK_SIZE,
  MAX_HEADER,
  FRAME_HEADER_SIZE,
  FRAME_IV_SIZE,
  FRAME_TAG_SIZE,
  MAX_FRAME_CIPHERTEXT,
  SESSION_KEY_SIZE,
  AES_ALGORITHM,
  HKDF_HASH
} = require('./constants');

/* JSON-compatible canonical JSON. Object keys are sorted recursively; array
   order is significant. Non-finite numbers are rejected rather than silently
   becoming null, because headers are authenticated as canonical bytes. */
function stableStringify(value) {
  const ancestors = new Set();

  function encode(item, inArray) {
    if (item === null) return 'null';
    const type = typeof item;
    if (type === 'string' || type === 'boolean') return JSON.stringify(item);
    if (type === 'number') {
      if (!Number.isFinite(item)) throw new RangeError('Cannot canonicalize a non-finite number');
      return JSON.stringify(item);
    }
    if (type === 'undefined' || type === 'function' || type === 'symbol') {
      return inArray ? 'null' : undefined;
    }
    if (type !== 'object') throw new TypeError('Cannot canonicalize a BigInt or unsupported value');
    if (ancestors.has(item)) throw new TypeError('Cannot canonicalize a cyclic object');

    ancestors.add(item);
    try {
      if (Array.isArray(item)) {
        const values = [];
        for (let i = 0; i < item.length; i++) values.push(encode(item[i], true));
        return '[' + values.join(',') + ']';
      }
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError('Canonical JSON values must be plain objects or arrays');
      }
      const properties = [];
      for (const key of Object.keys(item).sort()) {
        const encoded = encode(item[key], false);
        if (encoded !== undefined) properties.push(JSON.stringify(key) + ':' + encoded);
      }
      return '{' + properties.join(',') + '}';
    } finally {
      ancestors.delete(item);
    }
  }

  const result = encode(value, false);
  if (result === undefined) throw new TypeError('Value is not JSON-compatible');
  return result;
}

function manifestHash(manifest) {
  return crypto.createHash('sha256').update(stableStringify(manifest), 'utf8').digest('hex');
}

function contextBuffer(context) {
  if (typeof context !== 'string') throw new TypeError('Key derivation context must be a string');
  return Buffer.from(context, 'utf8');
}

function privateX25519Key(value) {
  let key = value;
  if (!(key instanceof crypto.KeyObject)) {
    if (!value || value.kty !== 'OKP' || value.crv !== 'X25519' || typeof value.d !== 'string') {
      throw new TypeError('Expected an X25519 private KeyObject or private JWK');
    }
    try {
      key = crypto.createPrivateKey({ key: value, format: 'jwk' });
    } catch (cause) {
      throw new Error('Invalid X25519 private key', { cause });
    }
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'x25519') {
    throw new TypeError('Expected an X25519 private key');
  }
  return key;
}

function publicX25519Key(value) {
  let key = value;
  if (!(key instanceof crypto.KeyObject)) {
    if (!value || value.kty !== 'OKP' || value.crv !== 'X25519' || typeof value.x !== 'string' || value.d !== undefined) {
      throw new TypeError('Expected an X25519 public KeyObject or public JWK');
    }
    try {
      key = crypto.createPublicKey({ key: value, format: 'jwk' });
    } catch (cause) {
      throw new Error('Invalid X25519 public key', { cause });
    }
  }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'x25519') {
    throw new TypeError('Expected an X25519 public key');
  }
  return key;
}

function deriveKey(privateKey, peerPublicKey, context) {
  const salt = contextBuffer(context);
  let shared;
  try {
    shared = crypto.diffieHellman({
      privateKey: privateX25519Key(privateKey),
      publicKey: publicX25519Key(peerPublicKey)
    });
  } catch (cause) {
    if (cause && cause.code === 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE') throw cause;
    throw new Error('X25519 key agreement failed', { cause });
  }
  if (shared.length !== SESSION_KEY_SIZE || shared.every(byte => byte === 0)) {
    throw new Error('X25519 key agreement produced an invalid shared secret');
  }
  return Buffer.from(crypto.hkdfSync(HKDF_HASH, shared, salt, salt, SESSION_KEY_SIZE));
}

function createSessionKey(senderEphemeralPrivateKeyObject, receiverExchangePublicJwk, context) {
  return deriveKey(senderEphemeralPrivateKeyObject, receiverExchangePublicJwk, context);
}

function deriveSessionKey(receiverPrivateKeyObject, senderEphemeralPublicJwk, context) {
  return deriveKey(receiverPrivateKeyObject, senderEphemeralPublicJwk, context);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateHeader(header) {
  if (!isObject(header)) throw new TypeError('Frame header must be an object');
  if (header.v !== PROTOCOL_VERSION) {
    throw new Error('Unsupported frame protocol version; expected ' + PROTOCOL_VERSION);
  }
  if (typeof header.type !== 'string' || header.type.length === 0) {
    throw new TypeError('Frame header type must be a non-empty string');
  }
  for (const name of ['epoch', 'offset', 'payloadLength', 'length']) {
    if (header[name] !== undefined && (!Number.isSafeInteger(header[name]) || header[name] < 0)) {
      throw new RangeError('Frame header ' + name + ' must be a non-negative safe integer');
    }
  }
  for (const name of ['transferId', 'fileId']) {
    if (header[name] !== undefined && typeof header[name] !== 'string') {
      throw new TypeError('Frame header ' + name + ' must be a string');
    }
  }
  return header;
}

function frameAad(header) {
  validateHeader(header);
  const aad = { v: PROTOCOL_VERSION, type: header.type };
  for (const name of ['transferId', 'epoch', 'fileId', 'offset']) {
    if (header[name] !== undefined) aad[name] = header[name];
  }
  return Buffer.from(stableStringify(aad), 'utf8');
}

function encodeHeader(header, plaintextLength) {
  validateHeader(header);
  const wireHeader = { ...header, length: plaintextLength };
  delete wireHeader.payloadLength;
  const json = Buffer.from(stableStringify(wireHeader), 'utf8');
  if (json.length === 0 || json.length > MAX_HEADER) {
    throw new RangeError('Frame header length must be between 1 and ' + MAX_HEADER);
  }
  return json;
}

function asBuffer(value, label) {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    throw new TypeError(label + ' must be a Buffer or Uint8Array');
  }
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function keyBuffer(key) {
  const bytes = asBuffer(key, 'Frame key');
  if (bytes.length !== SESSION_KEY_SIZE) throw new RangeError('Frame key must be 32 bytes');
  return bytes;
}

function ivBuffer(iv) {
  const bytes = asBuffer(iv, 'Frame IV');
  if (bytes.length !== FRAME_IV_SIZE) throw new RangeError('Frame IV must be 12 bytes');
  return bytes;
}

function ciphertextBuffer(ciphertext) {
  const bytes = asBuffer(ciphertext, 'Frame ciphertext');
  if (bytes.length < FRAME_TAG_SIZE || bytes.length > MAX_FRAME_CIPHERTEXT) {
    throw new RangeError('Frame ciphertext length must be between 16 and ' + MAX_FRAME_CIPHERTEXT);
  }
  return bytes;
}

function writeSocket(socket, frame) {
  return new Promise((resolve, reject) => {
    if (!socket || typeof socket.write !== 'function') {
      reject(new TypeError('A writable socket is required'));
      return;
    }
    let settled = false;
    const cleanup = () => socket.removeListener('error', onError);
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof socket.destroy === 'function') socket.destroy();
      reject(error);
    };
    const onError = error => fail(error);
    socket.once('error', onError);
    try {
      socket.write(frame, error => {
        if (settled) return;
        if (error) {
          fail(error);
          return;
        }
        settled = true;
        cleanup();
        resolve();
      });
    } catch (error) {
      fail(error);
    }
  });
}

async function sealFrame(socket, key, header, plaintext = Buffer.alloc(0)) {
  validateHeader(header);
  const bytes = asBuffer(plaintext, 'Frame plaintext');
  if (bytes.length > CHUNK_SIZE) throw new RangeError('Frame plaintext exceeds CHUNK_SIZE');
  const headerJson = encodeHeader(header, bytes.length);
  const iv = crypto.randomBytes(FRAME_IV_SIZE);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, keyBuffer(key), iv, { authTagLength: FRAME_TAG_SIZE });
  cipher.setAAD(frameAad(header));
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  const length = Buffer.allocUnsafe(FRAME_HEADER_SIZE);
  length.writeUInt32BE(headerJson.length, 0);
  await writeSocket(socket, Buffer.concat([length, headerJson, iv, ciphertext]));
}

function openFrameCiphertext(key, header, iv, ciphertext) {
  validateHeader(header);
  const encrypted = ciphertextBuffer(ciphertext);
  if (header.payloadLength !== undefined && header.payloadLength !== encrypted.length) {
    throw new RangeError('Frame header payloadLength does not match ciphertext length');
  }
  const decipher = crypto.createDecipheriv(AES_ALGORITHM, keyBuffer(key), ivBuffer(iv), {
    authTagLength: FRAME_TAG_SIZE
  });
  decipher.setAAD(frameAad(header));
  decipher.setAuthTag(encrypted.subarray(encrypted.length - FRAME_TAG_SIZE));
  try {
    return Buffer.concat([
      decipher.update(encrypted.subarray(0, encrypted.length - FRAME_TAG_SIZE)),
      decipher.final()
    ]);
  } catch (cause) {
    const error = new Error('Frame authentication failed', { cause });
    error.code = 'ERR_FRAME_AUTH';
    throw error;
  }
}

async function writePlainFrame(socket, header, payload = Buffer.alloc(0)) {
  validateHeader(header);
  if (header.type !== 'OPEN') throw new TypeError('Plain frames are reserved for the OPEN handshake');
  const bytes = asBuffer(payload, 'Frame payload');
  if (bytes.length > CHUNK_SIZE) throw new RangeError('Plain frame payload exceeds CHUNK_SIZE');
  const headerJson = encodeHeader(header, bytes.length);
  const length = Buffer.allocUnsafe(FRAME_HEADER_SIZE);
  length.writeUInt32BE(headerJson.length, 0);
  await writeSocket(socket, Buffer.concat([length, headerJson, bytes]));
}

function protocolError(message, code, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

class FrameReader {
  static readFrames(socket) {
    return new FrameReader().readFrames(socket);
  }

  async *readFrames(socket) {
    if (!socket || typeof socket[Symbol.asyncIterator] !== 'function') {
      throw new TypeError('FrameReader requires a readable socket');
    }
    const iterator = socket[Symbol.asyncIterator]();
    let buffered = Buffer.alloc(0);
    let ended = false;
    let completed = false;

    async function takeExact(size, allowCleanEof = false) {
      if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('Invalid frame read length');
      while (buffered.length < size) {
        if (ended) {
          if (allowCleanEof && buffered.length === 0) return null;
          throw protocolError('Socket closed in the middle of a frame', 'ERR_FRAME_TRUNCATED');
        }
        const next = await iterator.next();
        if (next.done) {
          ended = true;
        } else if (next.value && next.value.length > 0) {
          buffered = buffered.length === 0
            ? Buffer.from(next.value)
            : Buffer.concat([buffered, next.value]);
        }
      }
      if (size === 0) return Buffer.alloc(0);
      const result = Buffer.from(buffered.subarray(0, size));
      buffered = buffered.length === size ? Buffer.alloc(0) : buffered.subarray(size);
      return result;
    }

    try {
      while (true) {
        const lengthBytes = await takeExact(FRAME_HEADER_SIZE, true);
        if (lengthBytes === null) {
          completed = true;
          return;
        }
        const headerLength = lengthBytes.readUInt32BE(0);
        if (headerLength === 0 || headerLength > MAX_HEADER) {
          throw protocolError('Frame header length exceeds limit', 'ERR_FRAME_HEADER_LIMIT');
        }
        const headerBytes = await takeExact(headerLength);
        let header;
        try {
          header = JSON.parse(headerBytes.toString('utf8'));
          validateHeader(header);
          /* Also catches numbers such as 1e400, which JSON.parse turns into
             Infinity even though literal Infinity is not valid JSON. */
          stableStringify(header);
        } catch (cause) {
          throw protocolError('Invalid frame header JSON', 'ERR_FRAME_HEADER', cause);
        }

        const plain = header.type === 'OPEN';
        let plaintextLength = header.length;
        /* Accept payloadLength as an input alias for callers that describe the
           encrypted byte count directly; writers always emit plaintext length. */
        if (plaintextLength === undefined && header.payloadLength !== undefined) {
          plaintextLength = plain ? header.payloadLength : header.payloadLength - FRAME_TAG_SIZE;
        }
        if (!Number.isSafeInteger(plaintextLength) || plaintextLength < 0 || plaintextLength > CHUNK_SIZE) {
          throw protocolError('Frame header must declare a valid length', 'ERR_FRAME_LENGTH');
        }
        const ciphertextLength = plain ? plaintextLength : plaintextLength + FRAME_TAG_SIZE;
        if (ciphertextLength > MAX_FRAME_CIPHERTEXT) {
          throw protocolError('Frame payload length exceeds limit', 'ERR_FRAME_LENGTH_LIMIT');
        }
        const wireLength = plain ? plaintextLength : FRAME_IV_SIZE + ciphertextLength;
        const payload = await takeExact(wireLength);
        delete header.payloadLength;
        yield { header, payload };
      }
    } catch (error) {
      if (typeof socket.destroy === 'function') socket.destroy();
      throw error;
    } finally {
      if (!completed && typeof iterator.return === 'function') {
        try { await iterator.return(); } catch { }
      }
    }
  }
}

module.exports = {
  stableStringify,
  manifestHash,
  createSessionKey,
  deriveSessionKey,
  sealFrame,
  openFrameCiphertext,
  writePlainFrame,
  FrameReader
};
