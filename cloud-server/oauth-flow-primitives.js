'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');

function randomSecret(randomBytes) {
  const bytes = randomBytes(32);
  if (!Buffer.isBuffer(bytes) || bytes.length !== 32) throw new TypeError('OAuth requires 32 random bytes');
  return bytes.toString('base64url');
}

function secretHash(value) {
  if (typeof value !== 'string' || !value) throw new TypeError('OAuth secret is required');
  return createHash('sha256').update(value).digest('hex');
}

function sameHash(a, b) {
  const sha256 = /^[a-f0-9]{64}$/;
  return typeof a === 'string' && typeof b === 'string' && sha256.test(a) && sha256.test(b)
    && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function remainingMs({ startedAt, now, limitMs }) {
  return Math.max(0, limitMs - Math.max(0, now - startedAt));
}

module.exports = { randomSecret, secretHash, sameHash, remainingMs };
