'use strict';

// E5 (corte, punto 3): los grants/planes se leen de PostgreSQL con solo el pool; el runtime del cutover ya no existe.
const test = require('node:test');
const assert = require('node:assert/strict');
const grants = require('../access-grant-runtime');

test('el pool de PostgreSQL basta para leer grants; sin pool, catálogo heredado; authRuntime se rechaza', () => {
  grants.configure({ pool: { query: async () => ({ rows: [] }) } });
  assert.equal(grants.usesPostgresAccess(), true);
  grants.configure({ pool: null });
  assert.equal(grants.usesPostgresAccess(), false);
  grants.configure({ pool: {} });
  assert.equal(grants.usesPostgresAccess(), false, 'un objeto sin query no es un pool');
  assert.throws(() => grants.configure({ pool: { query() {} }, authRuntime: {} }), /cutover runtime/);
  grants.configure();
  assert.equal(grants.usesPostgresAccess(), false);
});
