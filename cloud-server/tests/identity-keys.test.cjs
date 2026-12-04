'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { emailKey, nameKey, providerKey, provisionalKey, lockIdentityKeys } = require('../identity-keys');

test('natural keys use JS normalization, separated domains and strict text', () => {
  assert.equal(emailKey('\u2002A@B.EXAMPLE\t'), 'bg:email:a@b.example');
  assert.equal(nameKey('\u2002@@ALICE\t'), 'bg:name:alice');
  assert.equal(providerKey('x', ' AbC '), 'bg:provider:x:AbC');
  assert.equal(provisionalKey('signup:opaque'), 'bg:provisional:signup:opaque');
  assert.throws(() => nameKey('@@'), { code: 'IDENTITY_INPUT_INVALID' });
  assert.throws(() => providerKey('x', 'a\0b'), { code: 'IDENTITY_INPUT_INVALID' });
  assert.throws(() => emailKey({}), { code: 'IDENTITY_INPUT_INVALID' });
});

test('natural locks consume signed PG hashes in ascending order, once per collision', async () => {
  const locks = [];
  const hashes = new Map([['bg:name:a', 12], ['bg:name:b', -4], ['bg:name:c', 12], ['bg:name:d', 2]]);
  const tx = { async query(sql, [value]) {
    if (sql.includes('hashtext')) return { rows: value.map(key => ({ hash: hashes.get(key) })) };
    assert.match(sql, /pg_advisory_xact_lock\(1,/);
    locks.push(value);
  } };
  await lockIdentityKeys(tx, [...hashes.keys(), 'bg:name:a']);
  assert.deepEqual(locks, [-4, 2, 12], 'P3 integer lock order');
});
