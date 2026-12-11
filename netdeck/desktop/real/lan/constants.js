'use strict';

/* Shared wire and persistence limits for the encrypted LAN transfer protocol. */
const APP_NAMESPACE = 'netdeck-lan';
const PROTOCOL_VERSION = 2;
const CAP_TRANSFER_V2 = 4;

const CHUNK_SIZE = 256 * 1024;
const MAX_HEADER = 16384;
const MAX_TRANSFER_FILES = 5000;
const MAX_TRANSFER_BYTES = 8 * 1024 ** 3;

const FRAME_HEADER_SIZE = 4;
const FRAME_IV_SIZE = 12;
const FRAME_TAG_SIZE = 16;
const MAX_FRAME_CIPHERTEXT = CHUNK_SIZE + FRAME_TAG_SIZE;
const SESSION_KEY_SIZE = 32;
const AES_ALGORITHM = 'aes-256-gcm';
const HKDF_HASH = 'sha256';

const TRANSFER_STATUSES = Object.freeze({
  PENDING: 'pending',
  OFFERED: 'offered',
  ACCEPTED: 'accepted',
  TRANSFERRING: 'transferring',
  PAUSED: 'paused',
  COMPLETE: 'complete',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired'
});
const TRANSFER_STATUS_LIST = Object.freeze(Object.values(TRANSFER_STATUSES));

const DEVICE_IDENTITY_FILENAME = 'device-identity.json';
const JOURNAL_SNAPSHOT_FILENAME = 'snapshot.json';
const JOURNAL_LOG_FILENAME = 'journal.log';

module.exports = {
  APP_NAMESPACE,
  PROTOCOL_VERSION,
  CAP_TRANSFER_V2,
  CHUNK_SIZE,
  MAX_HEADER,
  MAX_TRANSFER_FILES,
  MAX_TRANSFER_BYTES,
  FRAME_HEADER_SIZE,
  FRAME_IV_SIZE,
  FRAME_TAG_SIZE,
  MAX_FRAME_CIPHERTEXT,
  SESSION_KEY_SIZE,
  AES_ALGORITHM,
  HKDF_HASH,
  TRANSFER_STATUSES,
  TRANSFER_STATUS_LIST,
  DEVICE_IDENTITY_FILENAME,
  JOURNAL_SNAPSHOT_FILENAME,
  JOURNAL_LOG_FILENAME
};
