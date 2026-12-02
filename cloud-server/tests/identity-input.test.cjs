'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { pgText, pgJson, decodeProviderIdentity } = require('../identity-input');

const limits = { max: 4, field: 'payload' };
const invalid = field => ({ name: 'TypeError', code: 'IDENTITY_INPUT_INVALID', field, message: 'Invalid identity input.' });
const wrongTypes = [undefined, null, 42, true, {}, [], new String('ok')];
const unsafeText = ['a\0b', '\uD800', '\uDC00'];

test('pgText preserves valid text at the UTF-16 limit', () => {
  for (const text of ['', ' ABC', 'a😀b']) assert.equal(pgText(text, limits), text);
});

test('pgText rejects non-strings', () => {
  for (const value of wrongTypes) assert.throws(() => pgText(value, limits), invalid('payload'));
});

test('pgText rejects excess length', () => {
  assert.throws(() => pgText('ab😀c', limits), invalid('payload'));
});

test('pgText rejects NUL', () => {
  assert.throws(() => pgText('a\0b', limits), invalid('payload'));
});

test('pgText rejects unpaired surrogates', () => {
  for (const value of unsafeText.slice(1)) assert.throws(() => pgText(value, limits), invalid('payload'));
});

test('pgJson preserves decoded JSON and accepts reused objects', () => {
  const shared = Object.freeze({ '😀': 'a😀b' });
  const value = Object.freeze({ list: [shared, { next: shared }, null, false, 3.25, ''] });
  assert.equal(pgJson(value, limits), value);
  for (const scalar of [null, true, 123, 'text']) assert.equal(pgJson(scalar, limits), scalar);
});

test('pgJson rejects non-JSON values', () => {
  for (const value of [undefined, NaN, Infinity, 1n, Symbol(), () => {}, new Date(0), Array(1)]) {
    assert.throws(() => pgJson({ list: [value] }, limits), invalid('payload'));
  }
});

test('pgJson rejects circular references', () => {
  const array = [];
  array.push({ back: array });
  assert.throws(() => pgJson(array, limits), invalid('payload'));
});

test('pgJson rejects invalid strings at the root and in nested values', () => {
  for (const value of [...unsafeText, '12345']) {
    assert.throws(() => pgJson(value, limits), invalid('payload'));
    assert.throws(() => pgJson({ list: [{ next: [value] }] }, limits), invalid('payload'));
  }
});

test('pgJson rejects invalid nested keys', () => {
  for (const key of [...unsafeText, '12345']) {
    assert.throws(() => pgJson({ list: [{ [key]: 'ok' }] }, limits), invalid('payload'));
  }
});

const google = Object.freeze({ sub: '123456', email: 'User@example.test', email_verified: true, name: 'Ana 😀', picture: 'ignored' });
const xData = Object.freeze({ id: '12345678901234567890', username: 'Ana_1', name: 'Ana X', profile_image_url: 'ignored' });

test('Google decodes the userinfo shape and preserves strict email verification', () => {
  assert.deepEqual(decodeProviderIdentity('google', google), {
    id: google.sub, email: google.email, email_verified: true, name: google.name,
  });
  for (const value of [undefined, false, 'true', 1, {}]) {
    assert.equal(decodeProviderIdentity('google', { ...google, email_verified: value }).email_verified, false);
  }
});

test('X decodes the users/me data envelope without changing id or handle', () => {
  assert.deepEqual(decodeProviderIdentity('x', { data: xData }), {
    id: xData.id, username: xData.username, name: xData.name,
  });
});

test('provider decoder rejects unsupported providers and malformed response envelopes', () => {
  assert.throws(() => decodeProviderIdentity('other', {}), invalid('provider'));
  for (const value of [undefined, null, 42, 'text', []]) {
    assert.throws(() => decodeProviderIdentity('google', value), invalid('google'));
    assert.throws(() => decodeProviderIdentity('x', value), invalid('x'));
    assert.throws(() => decodeProviderIdentity('x', { data: value }), invalid('data'));
  }
  assert.throws(() => decodeProviderIdentity('x', xData), invalid('data'));
});

test('provider decoder rejects invalid required subjects', () => {
  for (const value of [...wrongTypes, ...unsafeText, '', '  ', '1'.repeat(256)]) {
    assert.throws(() => decodeProviderIdentity('google', { ...google, sub: value }), invalid('sub'));
    assert.throws(() => decodeProviderIdentity('x', { data: { ...xData, id: value } }), invalid('id'));
  }
});

test('Google rejects invalid required email', () => {
  for (const value of [...wrongTypes, ...unsafeText.map(value => `${value}@example.test`), '', 'bad', 'x@y@z.test', `${'a'.repeat(248)}@x.test`]) {
    assert.throws(() => decodeProviderIdentity('google', { ...google, email: value }), invalid('email'));
  }
});

test('X rejects invalid required username', () => {
  for (const value of [...wrongTypes, ...unsafeText, '', ' ', '@ana', 'ana-b', 'ana\n', 'a'.repeat(16)]) {
    assert.throws(() => decodeProviderIdentity('x', { data: { ...xData, username: value } }), invalid('username'));
  }
});

test('provider decoder omits invalid optional profile names', () => {
  for (const name of [...wrongTypes, ...unsafeText, '', '  ', 'a'.repeat(256)]) {
    assert.deepEqual(decodeProviderIdentity('google', { ...google, name }), {
      id: google.sub, email: google.email, email_verified: true,
    });
    assert.deepEqual(decodeProviderIdentity('x', { data: { ...xData, name } }), {
      id: xData.id, username: xData.username,
    });
  }
});
