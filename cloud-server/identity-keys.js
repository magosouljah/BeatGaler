'use strict';

const { isDeepStrictEqual } = require('node:util');
const { normalizeEmail } = require('./auth-helpers');
const { pgText } = require('./identity-input');
const { failure } = require('./identity-command');

function naturalKey(prefix, value) {
  if (!value || Buffer.byteLength(value) > 2000) throw failure('IDENTITY_INPUT_INVALID');
  return `bg:${prefix}:${value}`;
}

function emailKey(value) {
  return naturalKey('email', normalizeEmail(pgText(value, { max: 254, field: 'email' })));
}

function nameKey(value) {
  return naturalKey('name', pgText(value, { max: 255, field: 'name' }).trim().replace(/^@+/, '').toLowerCase());
}

function providerKey(provider, subject) {
  if (!['google', 'x'].includes(provider)) throw failure('OAUTH_PROVIDER_UNSUPPORTED');
  return naturalKey(`provider:${provider}`, pgText(subject, { max: 255, field: 'subject' }).trim());
}

function provisionalKey(value) {
  return naturalKey('provisional', pgText(value, { max: 255, field: 'provisionalId' }).trim());
}

async function lockIdentityKeys(tx, keys) {
  const unique = [...new Set(keys)];
  if (!unique.length) return;
  const { rows } = await tx.query('SELECT hashtext(key) AS hash FROM unnest($1::text[]) AS input(key)', [unique]);
  const hashes = rows.map(({ hash }) => hash);
  if (hashes.length !== unique.length || hashes.some(hash => !Number.isInteger(hash) || (hash | 0) !== hash)) {
    throw failure('IDENTITY_TX_ABORTED');
  }
  for (const hash of [...new Set(hashes)].sort((a, b) => a - b)) {
    await tx.query('SELECT pg_advisory_xact_lock(1, $1::integer)', [hash]);
  }
}

function compareIdentitySet(before, after) {
  if (!isDeepStrictEqual(before, after)) throw failure('IDENTITY_SET_CHANGED');
}

// run starts a fresh transaction, rolls back rejected work, and never retries an
// uncertain COMMIT. All retries share the caller's command deadline.
async function retryIdentityCommand(run, work) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await run(work);
    } catch (error) {
      if (!['IDENTITY_SET_CHANGED', '40P01', '40001'].includes(error.code)) throw error;
    }
  }
  throw failure('IDENTITY_TX_UNAVAILABLE');
}

module.exports = { emailKey, nameKey, providerKey, provisionalKey, lockIdentityKeys, compareIdentitySet, retryIdentityCommand };
