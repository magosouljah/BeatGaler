'use strict';

const crypto = require('node:crypto');
const { requiredEnv } = require('./runtime-env');

const ACTIVE_PENDING_STATES = new Set(['NEW', 'DELIVERY_PENDING', 'CODE_SENT', 'VERIFIED', 'ACTIVATING', 'PROVISIONING', 'RETRYABLE']);

function requirePepper(env = requiredEnv()) {
  const pepper = String(env.BEATGALER_SIGNUP_PEPPER || '').trim();
  if (!pepper || (env.NODE_ENV === 'production' && Buffer.byteLength(pepper, 'utf8') < 32)) {
    throw new Error('A signup challenge pepper is required.');
  }
  return pepper;
}

function digest(pepper, kind, value) {
  return crypto.createHmac('sha256', pepper).update(kind + '\0' + String(value || '')).digest('hex');
}

function safeEqualHex(left, right) {
  const a = Buffer.from(String(left || ''), 'hex');
  const b = Buffer.from(String(right || ''), 'hex');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function randomManualCode(randomBytes = crypto.randomBytes) {
  const max = 1_000_000;
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  while (true) {
    const value = randomBytes(4).readUInt32BE(0);
    if (value < limit) return String(value % max).padStart(6, '0');
  }
}

function normalizeManualCode(value) {
  const match = String(value ?? '').trim().match(/^([0-9]{3})(?:[ -]?)([0-9]{3})$/);
  return match ? match[1] + match[2] : null;
}

function formatManualCode(value) {
  const canonical = normalizeManualCode(value);
  if (!canonical) throw new TypeError('Manual verification code must contain exactly 6 digits.');
  return canonical.slice(0, 3) + '-' + canonical.slice(3);
}

function pendingPublic(row) {
  if (!row) return null;
  return {
    signup_id: String(row.id),
    status: String(row.status),
    expires_at: row.expires_at == null ? null : new Date(row.expires_at).toISOString(),
    challenge_expires_at: row.challenge_expires_at == null ? null : new Date(row.challenge_expires_at).toISOString(),
    resend_count: Number(row.resend_count || 0),
    verified: row.verified_at != null && Number.isFinite(new Date(row.verified_at).getTime()),
    active: row.status === 'ACTIVE',
  };
}

module.exports = { ACTIVE_PENDING_STATES, digest, safeEqualHex, randomManualCode, normalizeManualCode,
  formatManualCode, pendingPublic, requirePepper };
