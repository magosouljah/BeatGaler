'use strict';

// Emails and usernames are unique in PostgreSQL, but some writers commit there directly and others change the core's
// memory, which is saved later by a queue that every account shares. A collision in that queue stops all the saves
// (X137), so it must be found first: every writer takes its turn here until PostgreSQL and the memory agree again, and
// takes the same keys below. The turn covers this process (production runs a single Cloud); the keys, any other one.

const normalized = value => String(value || '').trim().replace(/^@+/, '').toLowerCase();
const emailKey = email => `identity-email:${String(email || '').trim().toLowerCase()}`;
const usernameKey = username => `identity-username:${normalized(username)}`;

let lastTurn = Promise.resolve();

// Not reentrant, and never for anything slow (Telegram, email, providers).
async function exclusiveIdentityWrite(work) {
  const previous = lastTurn;
  let finish;
  lastTurn = new Promise(resolve => { finish = resolve; });
  await previous;
  try { return await work(); } finally { finish(); }
}

// Until the transaction ends.
async function lockIdentityKey(client, key) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
}

// Until `work` ends. `work` must not resolve before PostgreSQL has its change.
async function withIdentityKey(client, key, work) {
  await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
  try {
    return await work();
  } finally {
    try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]); } catch {}
  }
}

// A change of email or username that the core makes in memory. `work` checks them with `claim` (its answers hold until
// the end), then changes the memory and saves without any await, or throws before changing anything.
function createIdentityClaim({ pool, flush }) {
  return work => exclusiveIdentityWrite(async () => {
    // Without PostgreSQL, the core's memory is the only authority.
    if (!pool) return work({ emailAvailable: async () => true, usernameAvailable: async () => true, sessionStored: async () => true });
    await flush();
    const client = await pool.connect();
    const keys = [];
    const available = async (key, sql, value, userId) => {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
      keys.push(key);
      return !(await client.query(sql, [value, String(userId)])).rows.length;
    };
    let lost;
    try {
      const result = await work({
        emailAvailable: (email, userId) => available(emailKey(email),
          'SELECT id FROM users WHERE lower(email)=lower($1) AND id<>$2 LIMIT 1', email, userId),
        usernameAvailable: (username, userId) => available(usernameKey(username),
          'SELECT id FROM users WHERE lower(username)=lower($1) AND id<>$2 LIMIT 1', username, userId),
        sessionStored: async (hash, userId) => (await client.query(
          'SELECT 1 FROM auth_sessions s WHERE session_key_hash=$1 AND user_id=$2 AND expires_at>now() AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id=s.user_id) LIMIT 1', [hash, String(userId)])).rows.length === 1,
      });
      await flush();
      return result;
    } finally {
      for (const key of keys) {
        try {
          const result = await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked', [key]);
          if (result.rows[0]?.unlocked !== true) lost = new Error('Identity lock release was not confirmed.');
        } catch (error) { lost = error; }
      }
      // A connection that may still hold a key must not return to the pool.
      client.release(lost);
    }
  });
}

module.exports = { createIdentityClaim, emailKey, usernameKey, exclusiveIdentityWrite, lockIdentityKey, withIdentityKey };
