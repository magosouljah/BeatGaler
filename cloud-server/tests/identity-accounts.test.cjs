'use strict';

// E5 · P9-B. PostgreSQL adapter of the account port (identity-accounts.js) with scripted SQL: contract codes, one budget
// of 3 attempts per command, seal target, the P3↔P5 bridge with evidence read in SQL, the store shapes and the mail
// written by P2-A through this adapter and claimed by P2-C. The real SQL runs in
// identity-account-contract-postgres.integration.cjs.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomBytes } = require('node:crypto');
const { sha256String } = require('../auth-helpers');
const { decryptSecretFromStorage } = require('../secret-envelope');
const { normalizeSecretKeyring } = require('../secret-keyring');
const { CONTRACT_CODES, contractError, createAccountStore, createOAuthFlow, createPostgresAccounts, inCommand,
  readFlowEvidence } = require('../identity-accounts');

const HASH = 'c'.repeat(64);
const EPOCH = 'd'.repeat(32);
const KEYRING = { key: randomBytes(32), keyVersion: 1 };

function scripted(rules, commandId = 'cmd-1') {
  const log = [];
  const query = async (sql, values = []) => {
    log.push({ sql, values });
    const rule = rules.find(([pattern]) => pattern.test(sql));
    const result = rule ? await rule[1](values, sql) : undefined;
    return { rows: [], rowCount: 0, ...result };
  };
  return { tx: { commandId, query }, query, log, saw: pattern => log.some(entry => pattern.test(entry.sql)) };
}

// Runs each transaction once on the scripted client and records the executor options it received.
function transactionsOn(db, { fail = null } = {}) {
  const calls = [];
  return { calls, async run(work, options = {}) {
    calls.push(options);
    if (fail) throw Object.assign(new Error('x'), { code: fail });
    return work(db.tx);
  } };
}

const codeOf = async (error, elsewhere = async () => false) => {
  try {
    await contractError(error, elsewhere);
  } catch (translated) {
    return translated;
  }
  assert.fail('contractError must throw');
};

test('module codes leave the port with the names of §10', async () => {
  const cases = [
    [{ code: 'IDENTITY_PROOF_INVALID' }, 'ACCOUNT_PROOF_STALE'],
    [{ code: 'EMAIL_VERIFICATION_REQUIRED' }, 'PASSWORD_VERIFIED_EMAIL_REQUIRED'],
    [{ code: 'SIGNUP_ACTIVATION_INVALID' }, 'SIGNUP_CONCESSION_LOST'],
    [{ code: 'IDENTITY_SET_CHANGED' }, 'IDENTITY_TX_UNAVAILABLE'],
    [{ code: '40P01' }, 'IDENTITY_TX_UNAVAILABLE'],
    [{ code: '57014' }, 'IDENTITY_TX_UNAVAILABLE'],
    [{ code: '42P01' }, 'SESSION_AUTHORITY_UNAVAILABLE'],
    [new Error('socket hang up'), 'SESSION_AUTHORITY_UNAVAILABLE'],
    [{ code: 'REAUTH_REQUIRED' }, 'REAUTH_REQUIRED'],
    [{ code: 'INSTALLATION_CONFLICT' }, 'INSTALLATION_CONFLICT'],
  ];
  for (const [error, expected] of cases) assert.equal((await codeOf(error)).code, expected, String(error.code));
  assert.equal((await codeOf({ code: 'REAUTH_REQUIRED' }, async () => true)).code, 'REAUTH_SCOPE_DENIED');
  assert.equal((await codeOf({ code: 'REAUTH_REQUIRED' }, async () => { throw new Error('down'); })).code, 'REAUTH_REQUIRED');
  const conflict = await codeOf({ code: '23505', constraint: 'users_email_lower_key' });
  assert.deepEqual({ code: conflict.code, field: conflict.field }, { code: 'IDENTITY_CONFLICT', field: 'email' });
  assert.equal((await codeOf({ code: 'IDENTITY_TX_TIMEOUT', retryAfterMs: 50 })).retryAfterMs, 50);
  const wrapped = Object.assign(new Error('EMAIL_CHANGE_RESEND_COOLDOWN', { cause: Object.assign(
    new Error('EMAIL_CHANGE_RESEND_COOLDOWN'), { code: 'EMAIL_CHANGE_RESEND_COOLDOWN', retryAfterMs: 60_000 }) }),
  { code: 'EMAIL_CHANGE_RESEND_COOLDOWN' });
  assert.equal((await codeOf(wrapped)).retryAfterMs, 60_000, 'the hint survives the executor wrapper');
  assert.equal((await codeOf({ code: 'IDENTITY_PROOF_INVALID', detail: 'secret' })).detail, undefined);
  assert.ok(Object.isFrozen(CONTRACT_CODES));
});

test('one port command has one budget: at most 3 transactions, each without retries of its own (§3.2)', async () => {
  const db = scripted([]);
  const transactions = transactionsOn(db);
  const store = createAccountStore({ pool: {}, transactions, commandOptions: { timeoutMs: 4000 } });
  await inCommand({ timeoutMs: 4000 }, async () => {
    for (let i = 0; i < 3; i++) await store.run(async () => ({}));
    await assert.rejects(store.run(async () => ({})), { code: 'IDENTITY_TX_UNAVAILABLE' });
  });
  assert.equal(transactions.calls.length, 3);
  for (const options of transactions.calls) {
    assert.equal(options.maxAttempts, 1);
    assert.ok(options.timeoutMs >= 1 && options.timeoutMs <= 4000);
  }
  // Outside a port command (module tests), each run is still a single attempt.
  await store.run(async () => ({}));
  assert.equal(transactions.calls.at(-1).maxAttempts, 1);
});

test('a P3 command that keeps deadlocking ends after 3 transactions, not 9', async () => {
  const db = scripted([]);
  const transactions = transactionsOn(db, { fail: '40P01' });
  const { accounts } = createPostgresAccounts({ pool: scripted([]), transactions, keyring: KEYRING,
    signupPepper: 'pepper' });
  await assert.rejects(accounts.disconnectProvider({ provider: 'google', actor: { userId: 'u1', sessionHash: HASH } }),
    { code: 'IDENTITY_TX_UNAVAILABLE' });
  assert.equal(transactions.calls.length, 3);
  assert.ok(transactions.calls.every(options => options.maxAttempts === 1));
});

test('the command context names the sealed user when the module result does not', async () => {
  const seals = db => db.log.filter(entry => /SET identity_command_id/.test(entry.sql)).map(entry => entry.values);
  let db = scripted([[/SET identity_command_id/, () => ({ rowCount: 1 })]]);
  let store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  await inCommand({ seal: true, user: 'usr_signup' }, () => store.run(async () => ({ ok: true })));
  assert.deepEqual(seals(db), [['usr_signup', 'cmd-1']]);
  db = scripted([[/SET identity_command_id/, () => ({ rowCount: 1 })]]);
  store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  await inCommand({ seal: true, user: 'usr_signup' }, () => store.run(async () => ({ userId: 'usr_result' })));
  assert.deepEqual(seals(db), [['usr_result', 'cmd-1']], 'the result user wins');
  db = scripted([]);
  store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  await inCommand({}, () => store.run(async () => ({ userId: 'usr_result' })));
  assert.deepEqual(seals(db), [], 'no seal unless the port asks');
});

function guardRows(epochs, user = null) {
  return scripted([
    [/pg_stat_clear_snapshot/, () => ({})],
    [/AS epoch/, () => ({ rows: epochs.map(epoch => ({ epoch })) })],
    [/FROM users u WHERE u.id = \$1/, () => ({ rows: user ? [user] : [] })],
  ]);
}

test('the P3 flow checks a P5 claim against evidence read in SQL, never against the claim itself', async () => {
  const claim = Object.freeze({ flowId: 'flow-1', provider: 'google', purpose: 'link', installationId: 'inst-1',
    epoch: EPOCH, snapshot: null, expected: Object.freeze({ userId: 'u1', g: '4', sessionHash: HASH }) });
  const seen = [];
  const flows = { assertActive: (given, evidence, options) => {
    seen.push({ given, evidence, options });
    return evidence.epoch === given.epoch && evidence.g === given.expected.g && evidence.sessionHash === HASH;
  } };
  const oauth = createOAuthFlow({ flows, claim });
  assert.equal(oauth.flow.id, 'flow-1');
  assert.equal(oauth.flow.userId, 'u1');
  assert.throws(() => oauth.flow.assertCurrent(), { code: 'OAUTH_FLOW_INVALID' }, 'no evidence read yet');
  assert.equal(seen.length, 0);
  // PostgreSQL shows another guard holder: the evidence carries that epoch, not the claim's.
  await oauth.refresh(guardRows(['e'.repeat(32)], { id: 'u1', g: '4', session: HASH, subject: 's', visible: false }).query);
  assert.throws(() => oauth.flow.assertCurrent(), { code: 'OAUTH_FLOW_INVALID' });
  assert.equal(seen.at(-1).evidence.epoch, 'e'.repeat(32));
  // The current holder and generation: accepted; assertDeliverable asks P5 to admit.
  await oauth.refresh(guardRows([EPOCH], { id: 'u1', g: '4', session: HASH, subject: 's', visible: false }).query);
  oauth.flow.assertCurrent();
  oauth.flow.assertDeliverable();
  assert.deepEqual(seen.at(-1).options, { admit: true });
  // A bump in PostgreSQL changes G and the flow stops.
  await oauth.refresh(guardRows([EPOCH], { id: 'u1', g: '5', session: HASH, subject: 's', visible: false }).query);
  assert.throws(() => oauth.flow.assertCurrent(), { code: 'OAUTH_FLOW_INVALID' });
  assert.throws(() => createOAuthFlow({ flows, claim: null }), { code: 'OAUTH_FLOW_INVALID' });
});

test('flow evidence: two guard holders or a missing user give nothing to match', async () => {
  const claim = { provider: 'x', expected: null, snapshot: '10:20:' };
  const two = await readFlowEvidence(guardRows([EPOCH, 'e'.repeat(32)]).query, claim, 'u1');
  assert.equal(two.epoch, null);
  const missing = await readFlowEvidence(guardRows([EPOCH]).query, claim, 'u1');
  assert.deepEqual({ epoch: missing.epoch, userId: missing.userId, g: missing.g }, { epoch: EPOCH, userId: null, g: null });
  const db = guardRows([EPOCH], { id: 'u1', g: '2', session: null, subject: 'sub', visible: true });
  const found = await readFlowEvidence(db.query, claim, 'u1');
  assert.deepEqual(found, { epoch: EPOCH, userId: 'u1', g: '2', sessionHash: null, providerSubject: 'sub',
    snapshotVisible: true });
  assert.match(db.log[0].sql, /pg_stat_clear_snapshot/, 'fresh statistics snapshot first');
});

test('store shapes: both installation spellings, closed signup columns and milliseconds', async () => {
  const db = scripted([
    [/FROM account_installations WHERE installation_id = \$1$/, () => ({
      rows: [{ installation_id: 'inst-1', user_id: null, token: 'oauth:f', until: 1000 }] })],
    [/UPDATE pending_signups SET/, () => ({ rowCount: 1 })],
  ]);
  const store = createAccountStore({ pool: {}, transactions: transactionsOn(db) });
  const row = await store.lockInstallation(db.tx, 'inst-1');
  assert.deepEqual(row, { installation_id: 'inst-1', user_id: null, userId: null, token: 'oauth:f', until: 1000 });
  assert.match(db.log[0].sql, /FOR NO KEY UPDATE/);
  await store.updateSignup(db.tx, 'psu_1', { status: 'CODE_SENT', last_sent_at: 1234 });
  const update = db.log.find(entry => /UPDATE pending_signups/.test(entry.sql));
  assert.match(update.sql, /last_sent_at = to_timestamp\(\$3::float8 \/ 1000\)/);
  assert.deepEqual(update.values, ['psu_1', 'CODE_SENT', 1234]);
  await assert.rejects(store.updateSignup(db.tx, 'psu_1', { 'status = 1; --': 'x' }), { code: 'IDENTITY_TX_ABORTED' });
  await assert.rejects(store.updateSignup(db.tx, 'psu_1', { created_at: 1 }), { code: 'IDENTITY_TX_ABORTED' });
  await assert.rejects(store.insertSession(db.tx, { userId: 'u1', sessionHash: 'raw-token' }),
    { code: 'IDENTITY_INPUT_INVALID' });
});

test('a reset mail written by P2-A through the adapter carries what P2-C needs to claim it', async () => {
  const user = { userId: 'u1', email: 'reset@example.test' };
  const outbox = [];
  const db = scripted([
    [/FOR NO KEY UPDATE/, () => ({ rows: [{ id: 'u1' }], rowCount: 1 })],
    [/INSERT INTO auth_delivery_outbox/, values => { outbox.push(values); return { rowCount: 1 }; }],
    [/INSERT INTO account_tokens/, () => ({ rowCount: 1 })],
    [/INSERT INTO account_notices/, () => ({ rowCount: 1 })],
    [/SET identity_command_id/, () => ({ rowCount: 1 })],
    [/AS has_password/, () => ({ rows: [{ has_password: true, email_hash: null }], rowCount: 1 })],
  ]);
  const pool = scripted([[/AS "userId"/, () => ({ rows: [user] })]]);
  const { accounts } = createPostgresAccounts({ pool, transactions: transactionsOn(db), keyring: KEYRING,
    signupPepper: 'pepper' });
  assert.deepEqual(await accounts.requestReset({ email: 'Reset@Example.test' }), { queued: true });
  assert.equal(outbox.length, 1);
  const [id, , signupId, userId, kind, subjectRef, destinationHash, , ciphertext, nonce, keyVersion] = outbox[0];
  assert.deepEqual([signupId, userId, kind, destinationHash], [null, 'u1', 'password_reset', sha256String(user.email)]);
  const keyring = normalizeSecretKeyring(KEYRING);
  const secret = JSON.parse(decryptSecretFromStorage({ ciphertext: Buffer.from(ciphertext, 'base64'),
    nonce: Buffer.from(nonce, 'base64'), keyVersion }, { resolveKey: keyring.resolveKey, aad: `auth-delivery:${id}` }));
  assert.equal(secret.email, user.email, 'P2-C and the worker read `email`');
  assert.equal(sha256String(secret.token), subjectRef, 'the subject is the token hash');

  // P2-C claims that same row through the adapter's processor store.
  const expiresAt = new Date(Date.now() + 600_000);
  const row = { id, kind, user_id: 'u1', signup_id: null, subject_ref: subjectRef, expires_at: expiresAt, state: 'PENDING',
    attempt_count: 0, claim_id: null, claim_until: null, secret_ciphertext: ciphertext, secret_nonce: nonce,
    secret_key_version: keyVersion };
  const updates = [];
  const worker = scripted([
    [/FOR UPDATE SKIP LOCKED/, () => ({ rows: [row] })],
    [/AS now/, () => ({ rows: [{ now: Date.now() }] })],
    [/AS "accountEmail"/, () => ({ rows: [{ userId: 'u1', accountEmail: user.email, deleted: false, tokenRef: subjectRef,
      tokenExpiresAt: expiresAt, changeRef: null, changeExpiresAt: null, changeState: null, changeEmail: null }] })],
    [/UPDATE auth_delivery_outbox SET/, values => { updates.push(values); return { rowCount: 1 }; }],
  ]);
  const port = createPostgresAccounts({ pool: worker, transactions: transactionsOn(worker), keyring: KEYRING,
    signupPepper: 'pepper' });
  const claimed = await port.accounts.claimDelivery();
  assert.equal(claimed.kind, 'password_reset');
  assert.equal(claimed.secret.email, user.email);
  assert.equal(updates[0][1], 'SENDING', 'claimed, not CANCELLED');
});

test('cleanup deletes at most 100 expired tokens per call, skipping locked rows (§2.4)', async () => {
  const cleaned = scripted([[/DELETE FROM account_tokens/, () => ({ rowCount: 4 })]]);
  const port = createPostgresAccounts({ pool: cleaned, transactions: transactionsOn(cleaned), keyring: KEYRING,
    signupPepper: 'pepper' });
  assert.equal(await port.accounts.cleanup(), 4);
  assert.match(cleaned.log[0].sql, /LIMIT 100 FOR UPDATE SKIP LOCKED/);
});
