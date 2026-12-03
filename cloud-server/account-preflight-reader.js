'use strict';

// E5 · P10. Reads, in ONE read-only REPEATABLE READ transaction, every row that the P7 classifier
// (identity-account-preflight.js) needs before 0047 is applied. It decides nothing in SQL: no filter, no normalization,
// no winner. The result only feeds analyzeAccountPreflight, which reports codes and counts; values never leave the boot.
// `imports` is empty: this cut imports nothing from JSON (no users; accounts-data.json is removed at deploy).

const SECTIONS = Object.freeze({
  users: 'SELECT id, username, email, password_hash FROM users',
  providers: 'SELECT user_id, provider, provider_subject FROM provider_identities',
  tombstones: 'SELECT user_id FROM account_tombstones',
  signups: `SELECT id, email_normalized, status, verified_at, activated_user_id, expires_at, password_hash, password_salt,
      link_token_hash, manual_code_hash, continuation_hash, challenge_expires_at FROM pending_signups`,
  ledger: 'SELECT signup_id, step, state, external_ref FROM auth_provisioning_ledger',
  outbox: 'SELECT signup_id, kind, state FROM auth_delivery_outbox',
  emailChanges: 'SELECT state, old_notice_sent_at FROM auth_email_changes',
  vaults: 'SELECT user_id FROM vaults',
  vaultCreations: 'SELECT user_id FROM vault_creations',
  payments: 'SELECT user_id FROM billing_payments',
});

async function readAccountPreflightSnapshot(pool) {
  const client = await pool.connect();
  let failed = null;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = { now: (await client.query('SELECT clock_timestamp() AS now')).rows[0].now,
      imports: { sessions: [], tokens: [], notices: [] } };
    for (const [name, sql] of Object.entries(SECTIONS)) snapshot[name] = (await client.query(sql)).rows;
    await client.query('COMMIT');
    return snapshot;
  } catch (error) {
    failed = error;
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(failed ?? undefined);
  }
}

module.exports = { PREFLIGHT_SECTIONS: SECTIONS, readAccountPreflightSnapshot };
