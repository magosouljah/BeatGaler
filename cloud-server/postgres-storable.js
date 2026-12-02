'use strict';

// The control-plane queue saves every account together, so one value that PostgreSQL cannot store stops all saves.
// Check request and provider data with these rules before changing memory.

const { hasPgTextCharacters } = require('./pg-text-characters');
// A btree index entry cannot exceed about 2700 bytes. Applies to the indexed email, username and provider subject.
const INDEXED_TEXT_MAX_BYTES = 2000;
const MAX_DATE_MS = 8.64e15;
// Installation links share one PostgreSQL row. Applies only to new links; matches the length safeRequestId allows.
const MAX_NEW_INSTALLATION_ID_LENGTH = 160;
const MAX_INSTALLATIONS_PER_ACCOUNT = 1000;

function isStorableText(value) {
  return hasPgTextCharacters(String(value));
}

function isOptionalText(value) {
  return value == null || (typeof value === 'string' && isStorableText(value));
}

function isIndexable(value) {
  return Buffer.byteLength(value || '', 'utf8') <= INDEXED_TEXT_MAX_BYTES;
}

function isStorableIdentity({ id, email, name, username }) {
  return typeof id === 'string' && Boolean(id.trim())
    && [id, email, name, username].every(isOptionalText) && [id, email, username].every(isIndexable);
}

// Tokens are encrypted as text, and their expiry becomes a PostgreSQL date.
function isStorableToken({ access_token: access, refresh_token: refresh, expires_in: expiresIn }) {
  if (![access, refresh].every(value => value == null || typeof value === 'string')) return false;
  if (expiresIn != null && !['number', 'string'].includes(typeof expiresIn)) return false;
  const seconds = Number(expiresIn || 0);
  return !Number.isFinite(seconds) || Date.now() + seconds * 1000 <= MAX_DATE_MS;
}

module.exports = { MAX_NEW_INSTALLATION_ID_LENGTH, MAX_INSTALLATIONS_PER_ACCOUNT, isStorableText, isStorableIdentity, isStorableToken };
