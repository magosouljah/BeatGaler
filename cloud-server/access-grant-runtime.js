'use strict';

// Web catalog compatibility. Historic grants are resolved by billing-access-resolver.js.
// E5 (corte): the PostgreSQL pool alone enables the grants/plans read; the retired cutover runtime is not consulted.
let postgres = null;

function configure({ pool = null, ...rest } = {}) {
  if (Object.hasOwn(rest, 'authRuntime')) throw new TypeError('access grants no longer take the cutover runtime');
  postgres = pool && typeof pool.query === 'function' ? { pool } : null;
}

function usesPostgresAccess() {
  return Boolean(postgres);
}

module.exports = { configure, usesPostgresAccess };
