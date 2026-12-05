'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { Pool } = require('pg');
const { applyMigrations, assertKnownMigrations, listMigrations } = require('../postgres-migrations');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');

const checksum = 'fbeb64c255aa6b8cee442eab443b247c3c686fa104c6cd99164af40e3a59d01a';
const secrets = ['challenge_expires_at', 'continuation_hash', 'link_token_hash', 'manual_code_hash', 'password_hash', 'password_salt'];
const cleared = Object.fromEntries(secrets.map(column => [column, null]));
const today = '2026-12-01T00:00:00Z';
const tomorrow = '2026-12-02T00:00:00Z';
const uuid = '2ae3a892-bdd7-43b0-884e-11fe7e9c1325';
const hash = digit => digit.repeat(64);

function insert(table, row) {
  const columns = Object.keys(row);
  return [`INSERT INTO ${table} (${columns}) VALUES (${columns.map((_, i) => '$' + (i + 1))})`, Object.values(row)];
}

function signup(id, fields) {
  return insert('pending_signups', {
    id, email_normalized: `${id}@example.test`, username_base: 'base', status: 'VERIFIED',
    password_hash: 'h', password_salt: 's', continuation_hash: 'c', link_token_hash: 'l', manual_code_hash: 'm',
    challenge_expires_at: tomorrow, expires_at: tomorrow, verified_at: today, ...fields,
  });
}

function mail(id, fields) {
  return insert('auth_delivery_outbox', {
    id, idempotency_key: id, kind: 'signup_verification', destination_hash: 'd',
    secret_ciphertext: 'c', secret_nonce: 'n', secret_key_version: 1, state: 'PENDING', ...fields,
  });
}

async function catalog(pool) {
  const { rows } = await pool.query(`
    SELECT 'table' AS kind, tablename AS name, '' AS detail FROM pg_tables WHERE schemaname = 'public'
    UNION ALL SELECT 'column', table_name || '.' || column_name, udt_name || ' ' || is_nullable || ' ' || coalesce(column_default, '')
      FROM information_schema.columns WHERE table_schema = 'public'
    UNION ALL SELECT 'trigger', tgrelid::regclass || '.' || tgname, pg_get_triggerdef(oid) || ' ' || tgenabled::text
      FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
    UNION ALL SELECT 'function', oid::regprocedure::text, pg_get_functiondef(oid)
      FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f'
    UNION ALL SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL SELECT 'constraint', conrelid::regclass || '.' || conname, pg_get_constraintdef(oid)
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'n'
    UNION ALL SELECT 'ledger', version, checksum_sha256 || ' ' || applied_at::text FROM schema_migrations
    ORDER BY 1, 2, 3`);
  return rows;
}

function difference(left, right) {
  const known = new Set(right.map(row => JSON.stringify(row)));
  return left.filter(row => !known.has(JSON.stringify(row)));
}

async function expectCheck(q, statement, table, check) {
  await assert.rejects(q(...statement), { code: '23514', table, constraint: check });
}

test('0047: migración de autoridad de cuenta con el runner del producto', { timeout: 120_000 }, async t => {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 1, connectionTimeoutMillis: 5000 });
  t.after(() => pool.end());

  // Esta prueba trata de 0047 sobre su base. Las migraciones posteriores son aditivas y tienen sus propias pruebas.
  const migrations = listMigrations().filter(({ version }) => version <= '0047');
  const base = migrations.slice(0, -1);
  const migration = migrations.at(-1);
  const versions = Array.from({ length: 47 }, (_, index) => String(index + 1).padStart(4, '0'));
  assert.deepEqual(migrations.map(({ version }) => version), versions);
  assert.equal(migration.name, '0047_account_authority.sql');
  assert.equal(createHash('sha256').update(readFileSync(migration.path)).digest('hex'), checksum);
  assert.equal(migration.checksumSha256, checksum);
  assert.deepEqual(await applyMigrations(pool, base), { applied: versions.slice(0, -1), skipped: [] });

  await pool.query("INSERT INTO users(id) VALUES ('legacy')");
  await pool.query(...signup('incomplete', { status: 'ACTIVE', verified_at: null }));
  await pool.query(...mail('legacy', { signup_id: 'incomplete', state: 'SENDING' }));
  const before = await catalog(pool);
  const timeoutSettings = async client => (await client.query(`SELECT name, setting, unit FROM pg_settings
    WHERE name IN ('lock_timeout', 'statement_timeout') ORDER BY name`)).rows;
  const limitsBefore = await timeoutSettings(pool);

  await t.test('un fallo después del último DDL revierte todo y deja libre el runner', async () => {
    assert.ok(migration.sql.endsWith('\nCOMMIT;\n'));
    const broken = { ...migration, sql: migration.sql.replace(/\nCOMMIT;\n$/, '\nSELECT 1 / 0;\nCOMMIT;\n') };
    await assert.rejects(applyMigrations(pool, [...base, broken]), { code: '22012' });
    assert.deepEqual(await catalog(pool), before);
    assert.deepEqual(await timeoutSettings(pool), limitsBefore);
    assert.equal((await pool.query("SELECT 1 FROM pending_signups WHERE id = 'incomplete' AND status = 'ACTIVE'")).rowCount, 1);
  });

  // Al asentar 0047, la conexión del runner todavía está en la misma transacción del DDL.
  let limitsDuring;
  const observedPool = {
    async connect() {
      const client = await pool.connect();
      return {
        release: () => client.release(),
        async query(sql, params) {
          if (sql.includes('INSERT INTO schema_migrations') && params[0] === '0047') {
            limitsDuring = await timeoutSettings(client);
          }
          return client.query(sql, params);
        },
      };
    },
  };
  assert.deepEqual(await applyMigrations(observedPool, migrations), { applied: ['0047'], skipped: versions.slice(0, -1) });
  assert.deepEqual(limitsDuring, [
    { name: 'lock_timeout', setting: '5000', unit: 'ms' },
    { name: 'statement_timeout', setting: '60000', unit: 'ms' },
  ]);
  assert.deepEqual(await timeoutSettings(pool), limitsBefore);

  await t.test('inventario, huella asentada y segunda aplicación idempotente', async () => {
    const after = await catalog(pool);
    const added = difference(after, before);
    const names = kind => added.filter(row => row.kind === kind).map(row => row.name).sort();
    assert.deepEqual(names('table'), ['account_notices', 'account_tokens', 'mfa_recovery_codes']);
    assert.deepEqual(names('column'), [
      ...['created_at', 'details', 'id', 'type', 'user_id'].map(column => 'account_notices.' + column),
      ...['consumed_at', 'expires_at', 'issued_at', 'kind', 'method', 'receipt_ciphertext', 'receipt_key_version',
        'receipt_nonce', 'request_hash', 'session_key_hash', 'token_hash', 'user_id'].map(column => 'account_tokens.' + column),
      'auth_delivery_outbox.claim_id', 'auth_delivery_outbox.claim_until', 'auth_delivery_outbox.expires_at',
      'auth_delivery_outbox.subject_ref', 'auth_delivery_outbox.user_id', 'auth_email_changes.session_key_hash',
      'auth_sessions.client_kind', 'auth_sessions.last_seen_at', 'mfa_recovery_codes.code_hash', 'mfa_recovery_codes.user_id',
      ...['activation_error', 'activation_id', 'activation_until', 'archived_at', ...secrets].map(column => 'pending_signups.' + column),
      'users.auth_bump_xid', 'users.auth_generation', 'users.provisional_id',
    ].sort());
    assert.deepEqual(names('trigger'), [
      'auth_delivery_outbox.auth_delivery_no_truncate', 'auth_delivery_outbox.auth_delivery_signup_no_delete',
      'auth_provisioning_ledger.auth_ledger_no_delete', 'pending_signups.pending_signups_identity',
      'pending_signups.pending_signups_no_delete', 'users.users_signup_evidence',
    ]);
    assert.ok(added.filter(row => row.kind === 'trigger').every(row => row.detail.endsWith(' O')));
    assert.deepEqual(names('function'), ['forbid_signup_evidence_delete()', 'guard_signup_identity()', 'protect_user_evidence()']);
    assert.deepEqual(names('index'), [
      'account_notices_pkey', 'account_notices_user_idx', 'account_tokens_expiry_idx', 'account_tokens_pkey',
      'account_tokens_request_idx', 'account_tokens_user_idx', 'auth_delivery_outbox_claim_idx', 'mfa_recovery_codes_pkey',
      'pending_signups_email_live_idx', 'pending_signups_user_idx', 'provider_identities_user_provider_idx', 'users_provisional_id_unique_idx',
    ]);
    const counts = {};
    for (const name of names('constraint')) {
      const [table] = name.split('.');
      counts[table] = (counts[table] ?? 0) + 1;
    }
    assert.deepEqual(counts, {
      account_notices: 3, account_tokens: 14, auth_delivery_outbox: 3, auth_email_changes: 1,
      mfa_recovery_codes: 3, pending_signups: 4, users: 2,
    });
    assert.deepEqual(difference(before, after).map(row => row.name).sort(), [
      ...secrets.map(column => 'pending_signups.' + column),
      'pending_signups.pending_signups_email_normalized_key', 'pending_signups_email_normalized_key',
    ].sort());
    assert.deepEqual(names('ledger'), ['0047']);
    assert.deepEqual((await pool.query('SELECT version, checksum_sha256 FROM schema_migrations ORDER BY version')).rows,
      migrations.map(({ version, checksumSha256 }) => ({ version, checksum_sha256: checksumSha256 })));
    assert.deepEqual(await applyMigrations(pool, migrations), { applied: [], skipped: versions });
    const crlf = { ...migration, sql: migration.sql.replaceAll('\n', '\r\n') };
    assert.deepEqual(await applyMigrations(pool, [...base, crlf]), { applied: [], skipped: versions });
    const changed = { ...migration, sql: migration.sql.replace("'5s'", "'6s'") };
    await assert.rejects(applyMigrations(pool, [...base, changed]), /Applied migration 0047 checksum mismatch/);
    await assert.rejects(assertKnownMigrations(pool, base), { code: 'CATALOG_SCHEMA_AHEAD', unknown: ['0047'] });
    assert.deepEqual(await catalog(pool), after);
  });

  // Una transacción por grupo y savepoints para conservar las fixtures después de cada rechazo esperado.
  async function step(name, exercise) {
    await t.test(name, async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const q = async (sql, values) => {
          await client.query('SAVEPOINT statement');
          try {
            return await client.query(sql, values);
          } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT statement');
            throw error;
          } finally {
            await client.query('RELEASE SAVEPOINT statement');
          }
        };
        await q("INSERT INTO users(id) VALUES ('owner'), ('other')");
        await exercise(q);
      } finally {
        try { await client.query('ROLLBACK'); } finally { client.release(); }
      }
    });
  }

  await step('usuarios, sesión y cambio de correo: valores heredados, provisionales, generación e índices únicos', async q => {
    assert.deepEqual((await q("SELECT auth_generation::text, auth_bump_xid::text, provisional_id FROM users WHERE id = 'legacy'")).rows,
      [{ auth_generation: '1', auth_bump_xid: null, provisional_id: null }]);
    const user = (id, fields) => insert('users', { id, ...fields });
    await q(...user('provisional', { provisional_id: 'signup:pending', auth_generation: 2 }));
    await q(...user('oauth', { provisional_id: 'oauth:x:' + hash('b') }));
    await expectCheck(q, user('bad', { auth_generation: 0 }), 'users', 'users_auth_generation_check');
    for (const fields of [{ provisional_id: 'oauth:x:abc' }, { provisional_id: 'signup:bad', email: 'bad@example.test' }]) {
      await expectCheck(q, user('bad', fields), 'users', 'users_provisional_check');
    }
    await assert.rejects(q(...user('duplicate', { provisional_id: 'signup:pending' })),
      { code: '23505', constraint: 'users_provisional_id_unique_idx' });
    await q("UPDATE users SET auth_bump_xid = pg_current_xact_id() WHERE id = 'owner'");
    assert.equal((await q("SELECT auth_bump_xid = pg_current_xact_id() AS own_xid FROM users WHERE id = 'owner'")).rows[0].own_xid, true);
    assert.equal((await q(`SELECT pg_visible_in_snapshot(pg_snapshot_xmax(snap), snap) AS visible
      FROM (SELECT pg_current_snapshot() AS snap) snapshot`)).rows[0].visible, false);
    const provider = (id, name) => insert('provider_identities', { id, user_id: 'owner', provider: name, provider_subject: id });
    await q(...provider('first', 'google'));
    await q(...provider('second', 'x'));
    await assert.rejects(q(...provider('duplicate', 'google')), { code: '23505', constraint: 'provider_identities_user_provider_idx' });
    await q(...insert('auth_sessions', { session_key_hash: hash('a'), user_id: 'owner', created_at: today, expires_at: tomorrow }));
    assert.deepEqual((await q("SELECT client_kind, last_seen_at FROM auth_sessions WHERE user_id = 'owner'")).rows,
      [{ client_kind: null, last_seen_at: null }]);
    const change = insert('auth_email_changes', {
      user_id: 'owner', request_id: 'r', old_email: 'old@example.test', new_email: 'new@example.test', token_hash: 't',
      state: 'PENDING', expires_at: tomorrow, session_key_hash: hash('d'),
    });
    await q(...change);
    await expectCheck(q, ["UPDATE auth_email_changes SET session_key_hash = 'bad'"], 'auth_email_changes',
      'auth_email_changes_session_key_hash_check');
  });

  await step('altas: concesión, archivo, secretos y unicidad parcial', async q => {
    const active = { status: 'ACTIVE', activated_user_id: 'owner', archived_at: today };
    await q(...signup('archived', { ...active, ...cleared }));
    await q(...signup('live', { email_normalized: 'archived@example.test' }));
    await assert.rejects(q(...signup('duplicate', { email_normalized: 'archived@example.test' })),
      { code: '23505', constraint: 'pending_signups_email_live_idx' });
    await expectCheck(q, signup('bad', { archived_at: today }), 'pending_signups', 'pending_signups_archive_check');
    await q(...signup('granted', { status: 'PROVISIONING', activation_id: uuid, activation_until: tomorrow }));
    for (const fields of [{ activation_until: null }, { verified_at: null }, { status: 'VERIFIED' }]) {
      await expectCheck(q, signup('bad', { status: 'PROVISIONING', activation_id: uuid, activation_until: tomorrow, ...fields }),
        'pending_signups', 'pending_signups_activation_check');
    }
    for (const column of secrets) {
      await expectCheck(q, signup('bad', { [column]: null }), 'pending_signups', 'pending_signups_secrets_check');
    }
    await q(...signup('expired', { status: 'EXPIRED', ...cleared, activation_error: 'x'.repeat(120) }));
    await expectCheck(q, signup('bad', { activation_error: 'x'.repeat(121) }), 'pending_signups', 'pending_signups_activation_error_check');
  });

  await step('outbox: tipos admitidos y reclamaciones completas solo en SENDING', async q => {
    const signupFields = { signup_id: 'incomplete' };
    const claim = { claim_id: uuid, claim_until: tomorrow };
    await q(...mail('valid', { ...signupFields, ...claim, state: 'SENDING' }));
    assert.deepEqual((await q("SELECT state, claim_id, claim_until FROM auth_delivery_outbox WHERE id = 'legacy'")).rows,
      [{ state: 'SENDING', claim_id: null, claim_until: null }]);
    for (const fields of [{ claim_until: null, state: 'SENDING' }, { claim_id: null, state: 'SENDING' }, { state: 'SENT' }]) {
      await expectCheck(q, mail('bad', { ...signupFields, ...claim, ...fields }), 'auth_delivery_outbox', 'auth_delivery_claim_check');
    }
    for (const kind of ['email_verification', 'password_reset', 'email_change_confirmation', 'email_changed_notice']) {
      const fields = { kind, user_id: 'owner', expires_at: tomorrow, subject_ref: 'request' };
      await q(...mail(kind, fields));
      for (const field of ['user_id', 'expires_at', 'subject_ref']) {
        await expectCheck(q, mail('bad', { ...fields, [field]: null }), 'auth_delivery_outbox', 'auth_delivery_kind_check');
      }
    }
    for (const fields of [{}, { ...signupFields, user_id: 'owner' }, { ...signupFields, expires_at: tomorrow }, { kind: 'unknown' }]) {
      await expectCheck(q, mail('bad', fields), 'auth_delivery_outbox', 'auth_delivery_kind_check');
    }
  });

  await step('tokens: hashes, vigencia, tipo, sesión, método, consumo y recibo', async q => {
    const token = fields => insert('account_tokens', {
      token_hash: hash('a'), user_id: 'owner', kind: 'password_reset', issued_at: today, expires_at: tomorrow, ...fields,
    });
    const reauth = { kind: 'reauth', session_key_hash: hash('b'), method: 'password' };
    const receipt = { receipt_ciphertext: Buffer.from('c'), receipt_nonce: Buffer.from('n'), receipt_key_version: 1 };
    const recovery = { ...reauth, method: 'password+recovery', request_hash: hash('c'), ...receipt };
    await q(...token({ ...recovery, token_hash: hash('b') }));
    await q(...token({ ...reauth, consumed_at: today, ...receipt, token_hash: hash('c') }));
    await q(...token({ token_hash: hash('d') }));
    await assert.rejects(q(...token(recovery)), { code: '23505', constraint: 'account_tokens_request_idx' });
    const { rows: checks } = await q(`SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid = 'account_tokens'::regclass AND contype = 'c'`);
    const checkNamedBy = pattern => {
      const matches = checks.filter(({ definition }) => pattern.test(definition));
      assert.equal(matches.length, 1, String(pattern));
      return matches[0].conname;
    };
    const receiptPair = /\(receipt_ciphertext IS NOT NULL\) =/;
    for (const [pattern, fields] of [
      [/token_hash ~/, { token_hash: 'bad' }], [/kind = ANY/, { kind: 'unknown' }],
      [/session_key_hash ~/, { ...reauth, session_key_hash: 'bad' }], [/method = ANY/, { ...reauth, method: 'sms' }],
      [/request_hash ~/, { ...recovery, request_hash: 'bad' }], [/receipt_key_version > 0/, { ...recovery, receipt_key_version: 0 }],
      [/expires_at > issued_at/, { expires_at: today }], [/num_nonnulls\(session_key_hash, method\)/, { ...reauth, session_key_hash: null }],
      [/num_nonnulls\(receipt_ciphertext, receipt_nonce, receipt_key_version\)/, { ...recovery, receipt_nonce: null }],
      [/method IS (?:NOT )?DISTINCT FROM 'password\+recovery'/, { ...reauth, method: 'password+recovery' }],
      [receiptPair, { ...reauth, consumed_at: today }],
    ]) await expectCheck(q, token(fields), 'account_tokens', checkNamedBy(pattern));
    // Consumir un token normal también exige un recibo por el CHECK de pareja.
    // Aislamos el CHECK de consumo durante este caso y restauramos el DDL con el rollback del grupo.
    await q(`ALTER TABLE account_tokens DROP CONSTRAINT "${checkNamedBy(receiptPair)}"`);
    await expectCheck(q, token({ consumed_at: today }), 'account_tokens', checkNamedBy(/\(consumed_at IS NULL\) OR \(kind = 'reauth'/));
  });

  await step('códigos y avisos: claves, formato y relaciones de las cuatro tablas auxiliares', async q => {
    const code = (user_id, code_hash) => insert('mfa_recovery_codes', { user_id, code_hash });
    const notice = (user_id, details) => insert('account_notices', { id: `notice-${user_id}`, user_id, details, type: 'test', created_at: today });
    await expectCheck(q, code('owner', 'bad'), 'mfa_recovery_codes', 'mfa_recovery_codes_code_hash_check');
    await expectCheck(q, notice('owner', '[]'), 'account_notices', 'account_notices_details_check');
    await q(...code('owner', hash('a')));
    await q(...notice('owner', '{}'));
    await assert.rejects(q(...code('owner', hash('a'))), { code: '23505', constraint: 'mfa_recovery_codes_pkey' });
    for (const fields of [[null, hash('a')], ['owner', null]]) {
      await assert.rejects(q(...code(...fields)), { code: '23502' });
    }
    const token = user_id => insert('account_tokens', {
      token_hash: hash('a'), user_id, kind: 'email_verification', issued_at: today, expires_at: tomorrow,
    });
    const delivery = user_id => mail('user-mail', { user_id, kind: 'email_verification', subject_ref: 'request', expires_at: tomorrow });
    for (const [table, statement] of [
      ['account_tokens', token('missing')], ['account_notices', notice('missing', '{}')],
      ['mfa_recovery_codes', code('missing', hash('a'))], ['auth_delivery_outbox', delivery('missing')],
    ]) await assert.rejects(q(...statement), { code: '23503', constraint: table + '_user_id_fkey' });
    await q(...token('owner'));
    await q(...delivery('owner'));
    assert.equal((await q("DELETE FROM users WHERE id = 'owner'")).rowCount, 1);
    for (const table of ['account_tokens', 'account_notices', 'mfa_recovery_codes', 'auth_delivery_outbox']) {
      assert.equal((await q(`SELECT 1 FROM ${table} WHERE user_id = 'owner'`)).rowCount, 0, table);
    }
  });

  await step('triggers de alta: identidad inmutable y activación completa, incluido el legado incompleto', async q => {
    const immutable = { code: '23514', message: 'SIGNUP_IDENTITY_IMMUTABLE' };
    const incomplete = { code: '23514', message: 'SIGNUP_ACTIVATION_INCOMPLETE' };
    await assert.rejects(q(...signup('invalid', { status: 'ACTIVE' })), incomplete);
    await q(...signup('pending'));
    for (const change of ["id = 'renamed'", "email_normalized = 'different@example.test'"]) {
      await assert.rejects(q(`UPDATE pending_signups SET ${change} WHERE id = 'pending'`), immutable);
    }
    await assert.rejects(q("UPDATE pending_signups SET status = 'ACTIVE' WHERE id = 'pending'"), incomplete);
    assert.equal((await q("UPDATE pending_signups SET status = 'ACTIVE', activated_user_id = 'owner' WHERE id = 'pending'")).rowCount, 1);
    for (const change of ["status = 'EXPIRED'", 'verified_at = NULL', "activated_user_id = 'other'"]) {
      await assert.rejects(q(`UPDATE pending_signups SET ${change} WHERE id = 'pending'`), immutable);
    }
    assert.equal((await q("UPDATE pending_signups SET archived_at = now(), password_hash = NULL WHERE id = 'pending'")).rowCount, 1);
    await assert.rejects(q("UPDATE pending_signups SET archived_at = NULL WHERE id = 'pending'"), immutable);
    await assert.rejects(q("UPDATE pending_signups SET verified_at = now(), activated_user_id = 'owner' WHERE id = 'incomplete'"), immutable);
    await assert.rejects(q("UPDATE pending_signups SET archived_at = now() WHERE id = 'incomplete'"), incomplete);
    assert.equal((await q("UPDATE pending_signups SET continuation_hash = NULL WHERE id = 'incomplete'")).rowCount, 1);
  });

  await step('triggers de borrado: evidencia de altas, ledger, outbox y usuarios', async q => {
    const evidence = { code: '23514', message: 'SIGNUP_EVIDENCE_REQUIRED' };
    await q(...insert('auth_provisioning_ledger', { signup_id: 'incomplete', step: 'vault', state: 'PENDING', idempotency_key: 'ledger' }));
    for (const [table, key] of [['pending_signups', 'id'], ['auth_provisioning_ledger', 'signup_id']]) {
      for (const where of ['', ' WHERE false']) await assert.rejects(q(`DELETE FROM ${table}${where}`), evidence);
      assert.equal((await q(`UPDATE ${table} SET updated_at = now() WHERE ${key} = 'incomplete'`)).rowCount, 1);
    }
    await assert.rejects(q('TRUNCATE pending_signups CASCADE'), evidence);
    await assert.rejects(q('TRUNCATE auth_provisioning_ledger'), evidence);
    await assert.rejects(q('TRUNCATE auth_delivery_outbox'), evidence);
    await assert.rejects(q("DELETE FROM auth_delivery_outbox WHERE id = 'legacy'"), evidence);
    assert.equal((await q('DELETE FROM auth_delivery_outbox WHERE false')).rowCount, 0);
    await q(...mail('disposable', { kind: 'password_reset', user_id: 'other', expires_at: tomorrow, subject_ref: 'request' }));
    assert.equal((await q("DELETE FROM auth_delivery_outbox WHERE id = 'disposable'")).rowCount, 1);
    await q("INSERT INTO users (id, provisional_id) VALUES ('marked', 'signup:marked')");
    await q(...signup('linked', { status: 'ACTIVE', activated_user_id: 'owner' }));
    await q("INSERT INTO provider_identities (id, user_id, provider, provider_subject) VALUES ('identity', 'other', 'x', 'subject')");
    for (const id of ['marked', 'owner', 'other']) {
      await assert.rejects(q('DELETE FROM users WHERE id = $1', [id]), { code: '23514', message: 'USER_EVIDENCE_REQUIRED' });
    }
    assert.equal((await q("SELECT 1 FROM pending_signups WHERE id = 'linked' AND activated_user_id = 'owner'")).rowCount, 1);
    assert.equal((await q("SELECT 1 FROM provider_identities WHERE user_id = 'other'")).rowCount, 1);
    assert.equal((await q("DELETE FROM users WHERE id = 'legacy'")).rowCount, 1);
  });

  await step('un usuario sin evidencia protegida conserva las cascadas heredadas de vault y pagos', async q => {
    const billing = { provider: 'polar', provider_environment: 'sandbox' };
    for (const id of ['owner', 'other']) {
      await q(...insert('vaults', { id: 'vault-' + id, user_id: id, telegram_chat_id: id === 'owner' ? '-1001' : '-1002' }));
      await q(...insert('entitlements', { id: 'right-' + id, user_id: id, plan_id: 'paid_entry', source: 'test', starts_at: today }));
      await q(...insert('billing_payments', {
        id: 'payment-' + id, user_id: id, ...billing, provider_payment_id: 'payment-' + id,
        offer_id: 'offer', amount_minor: 1, currency: 'usd', status: 'succeeded',
      }));
      await q(...insert('billing_webhook_events', {
        event_id: 'webhook-' + id, event_type: 'test', subject_id: id,
        provider_created_at: 1, state: 'RECEIVED', resolved_user_id: id, ...billing,
      }));
      await q(...insert('vault_creations', { user_id: id, attempt_id: uuid }));
    }
    assert.equal((await q("DELETE FROM users WHERE id = 'owner'")).rowCount, 1);
    for (const table of ['vaults', 'entitlements', 'billing_payments']) {
      assert.deepEqual((await q(`SELECT user_id FROM ${table}`)).rows, [{ user_id: 'other' }], table);
    }
    assert.deepEqual((await q('SELECT event_id, resolved_user_id FROM billing_webhook_events ORDER BY event_id')).rows, [
      { event_id: 'webhook-other', resolved_user_id: 'other' },
      { event_id: 'webhook-owner', resolved_user_id: null },
    ]);
    assert.equal((await q("SELECT 1 FROM vault_creations WHERE user_id = 'owner'")).rowCount, 1);
  });
});
