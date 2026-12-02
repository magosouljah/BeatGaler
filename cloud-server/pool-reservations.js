'use strict';

// N3: activation holds one client across external waits. Installation writes have short native transactions. The save
// queue has its own pool. Four clients always stay outside, as in `main`: the identity turn's (identity-claims.js), the
// new signups' (one at a time, pending-signup-service.js) and at least two for everything else.
const CLIENTS_OUTSIDE = 4;
// What one account or signup may hold at once: nobody can use up the limit alone.
const UNITS_PER_OWNER = 2;

function poolLimitError() {
  return Object.assign(new Error('Too many concurrent operations.'), { code: 'POOL_RESERVATION_LIMIT', retryAfterMs: 1000 });
}

function createPoolReservations({ max = 10 } = {}) {
  const capacity = Math.max(UNITS_PER_OWNER, Number(max) - CLIENTS_OUTSIDE);
  const owners = new Map();
  let used = 0;

  // Returns the function that frees the units, once, or null. Call it before asking the pool for a client.
  function reserve(owner, units = 1, limit = capacity) {
    const key = String(owner || '');
    const held = owners.get(key) || 0;
    if (used + units > limit || (key && held + units > UNITS_PER_OWNER)) return null;
    used += units;
    if (key) owners.set(key, held + units);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      used -= units;
      if (!key) return;
      const left = owners.get(key) - units;
      if (left) owners.set(key, left);
      else owners.delete(key);
    };
  }

  return Object.freeze({ capacity, reserve, used: () => used });
}

module.exports = { createPoolReservations, poolLimitError, UNITS_PER_OWNER };
