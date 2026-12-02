'use strict';

const { requiredEnv } = require('./runtime-env');
const crypto = require('node:crypto');
const { hashPassword } = require('./password-kdf');
const { poolLimitError } = require('./pool-reservations');

const MAX_CONCURRENT_BEGINS = 20;

const {
  ACTIVE_PENDING_STATES,
  normalizeEmail,
  requirePepper,
  digest,
  safeEqualHex,
} = require('./pending-signup-runtime');

function coded(message, code, extras = {}) {
  return Object.assign(new Error(message), { code, ...extras });
}

function createPendingSignupService({
  pool,
  runtime,
  env = requiredEnv(),
  now = () => Date.now(),
} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('Pending signup service requires PostgreSQL.');
  if (!runtime || typeof runtime.create !== 'function') throw new Error('Pending signup service requires pending signup runtime.');
  const pepper = requirePepper(env);
  const cooldownMs = Math.max(1_000, Number(env.BEATGALER_SIGNUP_RESEND_COOLDOWN_MS || 60_000));

  // The client returns to the pool only without this lock or an open transaction, as in signup-activation-coordinator.js.
  async function withEmailLock(email, work) {
    const client = await pool.connect();
    const normalized = normalizeEmail(email);
    const lockKey = `pending-signup:${normalized}`;
    // Set only when PostgreSQL confirms the lock, and cleared if this client may still have a transaction open.
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
      locked = true;
      return await work(client, normalized);
    } catch (error) {
      // A failed `work` can leave a transaction open. ROLLBACK also succeeds if there is none.
      locked &&= (await client.query('ROLLBACK').catch(() => null))?.command === 'ROLLBACK';
      throw error;
    } finally {
      let unlocked = false;
      if (locked) {
        const result = await client.query(
          'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked', [lockKey],
        ).catch(() => null);
        unlocked = result?.rows?.[0]?.unlocked === true;
      }
      // Otherwise discard the client: closing its connection ends its transaction and frees its lock.
      client.release(!unlocked);
    }
  }

  // One at a time, each with a single client, and the others wait without any (N3).
  let lastBegin = Promise.resolve();
  let begins = 0;
  async function begin(input = {}) {
    if (begins >= MAX_CONCURRENT_BEGINS) throw poolLimitError();
    begins += 1;
    const previous = lastBegin;
    let finish;
    lastBegin = new Promise(resolve => { finish = resolve; });
    try {
      await previous;
      return await beginOnce(input);
    } finally {
      begins -= 1;
      finish();
    }
  }

  async function beginOnce(input) {
    const email = normalizeEmail(input.email);
    return withEmailLock(email, async client => {
      const existingUser = await client.query('SELECT id FROM users WHERE lower(email)=lower($1) LIMIT 1', [email]);
      if (existingUser.rows.length) {
        return { accepted: true, created: false, reason: 'existing_account' };
      }
      const existing = await client.query('SELECT id,status,expires_at,password_hash,password_salt,challenge_expires_at FROM pending_signups WHERE email_normalized=$1 LIMIT 1', [email]);
      const row = existing.rows[0] || null;
      const active = row && ACTIVE_PENDING_STATES.has(String(row.status)) && new Date(row.expires_at).getTime() > now();
      if (active) {
        // A user who left the verification screen can reclaim their own pending
        // signup with its password. Keep the challenge and resend counters intact.
        if (['NEW', 'DELIVERY_PENDING', 'CODE_SENT'].includes(String(row.status))
          && row.password_hash && row.password_salt && typeof input.password === 'string') {
          const suppliedHash = await hashPassword(input.password, row.password_salt);
          if (safeEqualHex(row.password_hash, suppliedHash)) {
            const continuation = `sc_${crypto.randomBytes(18).toString('base64url')}`;
            const updated = await client.query(`UPDATE pending_signups SET continuation_hash=$2,updated_at=now()
              WHERE id=$1 AND status IN ('NEW','DELIVERY_PENDING','CODE_SENT') AND expires_at>now()
              RETURNING id,status,expires_at,challenge_expires_at`,
            [row.id, digest(pepper, 'continuation', continuation)]);
            if (updated.rows[0]) {
              const recovered = updated.rows[0];
              return { accepted: true, created: true, recovered: true,
                signup_id: String(recovered.id), continuation_secret: continuation,
                status: String(recovered.status), expires_at: new Date(recovered.expires_at).toISOString(),
                challenge_expires_at: recovered.challenge_expires_at ? new Date(recovered.challenge_expires_at).toISOString() : null };
            }
          }
        }
        // N5: someone else may have started this signup with the email of its owner. Until somebody proves the mailbox,
        // a new start replaces it in the same ID, within the quota of messages per email; the earlier codes and
        // continuation stop working. Over the quota, the answer is the usual one and nothing is replaced or sent.
        if (['NEW', 'DELIVERY_PENDING', 'CODE_SENT'].includes(String(row.status)) && input.replaceAllowed === true) {
          try {
            const replaced = await runtime.create(input, { lockClient: client, replaceUnverified: true });
            return { accepted: true, created: true, ...replaced };
          } catch (error) {
            if (!['SIGNUP_NOT_REPLACEABLE', 'SIGNUP_ACTIVATION_PENDING'].includes(String(error?.code || ''))) throw error;
          }
        }
        return { accepted: true, created: false, reason: 'pending_exists' };
      }
      const created = await runtime.create(input, { lockClient: client });
      return { accepted: true, created: true, ...created };
    });
  }

  async function loginGate(email) {
    const normalized = normalizeEmail(email);
    if (!normalized) return { blocked: false };
    const result = await pool.query(`SELECT id,status,updated_at,expires_at
      FROM pending_signups WHERE email_normalized=$1 LIMIT 1`, [normalized]);
    const row = result.rows[0] || null;
    if (!row) return { blocked: false };
    const status = String(row.status || '');
    if (status === 'ACTIVE' || status === 'EXPIRED' || status === 'CANCELLED') return { blocked: false, status };
    if (ACTIVE_PENDING_STATES.has(status)) {
      return { blocked: true, status, signupId: String(row.id) };
    }
    return { blocked: false, status };
  }

  async function resend({ signupId, continuationSecret } = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT * FROM pending_signups WHERE id=$1 FOR UPDATE', [String(signupId || '')]);
      const row = result.rows[0];
      const expected = digest(pepper, 'continuation', continuationSecret);
      if (!row || !safeEqualHex(String(row.continuation_hash || ''), expected)) {
        throw coded('Signup continuation is invalid.', 'SIGNUP_CONTINUATION_INVALID');
      }
      if (!['DELIVERY_PENDING','CODE_SENT','RETRYABLE'].includes(String(row.status || ''))) {
        throw coded('Signup challenge cannot be resent in this state.', 'SIGNUP_RESEND_NOT_ALLOWED');
      }
      const requestedAt = row.last_requested_at ? new Date(row.last_requested_at).getTime() : 0;
      const remaining = requestedAt ? cooldownMs - (now() - requestedAt) : 0;
      if (remaining > 0) {
        throw coded('Please wait before requesting another verification email.', 'SIGNUP_RESEND_COOLDOWN', { retryAfterMs: remaining });
      }
      await client.query('UPDATE pending_signups SET last_requested_at=now(),updated_at=now() WHERE id=$1', [row.id]);
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    } finally {
      client.release();
    }
    return runtime.resend({ signupId, continuationSecret });
  }

  async function requeueStaleDeliveries({ staleMs = 5 * 60_000 } = {}) {
    const delay = Math.max(60_000, Number(staleMs || 5 * 60_000));
    const result = await pool.query(`
      UPDATE auth_delivery_outbox
      SET state='RETRYABLE', available_at=now(), last_error_code=COALESCE(last_error_code,'STALE_SENDING_RECOVERED'), updated_at=now()
      WHERE state='SENDING' AND updated_at <= now() - ($1::bigint * interval '1 millisecond')
      RETURNING id
    `, [delay]);
    return result.rows.length;
  }

  async function recoverStaleActivations({ staleMs = 5 * 60_000 } = {}) {
    const delay = Math.max(60_000, Number(staleMs || 5 * 60_000));
    const result = await pool.query(`
      UPDATE pending_signups
      SET status='RETRYABLE',updated_at=now()
      WHERE status IN ('ACTIVATING','PROVISIONING')
        AND updated_at <= now() - ($1::bigint * interval '1 millisecond')
      RETURNING id
    `, [delay]);
    return result.rows.length;
  }

  return {
    begin,
    loginGate,
    resend,
    verify: input => runtime.verify(input),
    status: input => runtime.status(input),
    claimActivation: input => runtime.claimActivation(input),
    setActivationState: (...args) => runtime.setActivationState(...args),
    claimDelivery: () => runtime.claimDelivery(),
    completeDelivery: (...args) => runtime.completeDelivery(...args),
    requeueStaleDeliveries,
    recoverStaleActivations,
    constants: { cooldownMs },
  };
}

module.exports = { createPendingSignupService };
