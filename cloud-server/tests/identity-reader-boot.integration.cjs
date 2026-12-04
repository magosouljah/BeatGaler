'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootCloud } = require('./helpers/boot-gates.cjs');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');

const { url, allow } = runnerDatabase();
const pg = {
  BEATGALER_POSTGRES_ENABLED: 'true',
  DATABASE_URL: url,
  BEATGALER_POSTGRES_SSL_MODE: 'disable',
  BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres',
  BEATGALER_SIGNUP_PEPPER: 'test-only-authority-pepper-0123456789abcdef',
  BEATGALER_SECRET_ENVELOPE_KEY_B64: Buffer.alloc(32, 7).toString('base64'),
};

test('the real composed Cloud boots the PostgreSQL account authority on a fresh database', async () => {
  const result = await bootCloud(pg, { pgAllow: allow, timeoutMs: 90_000 });
  assert.equal(result.failureMessage, null, result.output.slice(-1500));
  assert.equal(result.listening, true, result.output.slice(-1500));
  assert.match(result.output, /authority=postgres accounts=postgres/);
});

test('the real composed Cloud rejects the retired JSON config before listen', async () => {
  const result = await bootCloud({ ...pg, BEATGALER_CONTROL_PLANE_AUTHORITY: 'json' }, { pgAllow: allow });
  assert.equal(result.listening, false);
  assert.match(result.failureMessage ?? '', /ACCOUNT_AUTHORITY_JSON_RETIRED/);
  assert.notEqual(result.exitCode, 0);
});
