'use strict';

// E5 · P9-B. The common port suite (identity-account-contract.cjs) on PostgreSQL, with the real modules composed by
// identity-accounts.js. It creates its own database with a random name on the server the runner verified, applies every
// migration, and drops it at the end. Run only through `node scripts/run-cloud-tests.mjs --integration`.
//
// The pool has ONE client: a command that opened a second client while holding the first would wait and fail by timeout,
// so a nested connection cannot pass unseen. The OAuth guard epoch is held by a separate client, like the single Cloud.
const { randomBytes } = require('node:crypto');
const { Client, Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { sha256String } = require('../auth-helpers');
const { createIdentityTransactions } = require('../identity-transaction');
const { createPostgresAccounts } = require('../identity-accounts');
const { createIdentityVaults } = require('../identity-vaults');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { POSTGRES_PENDING, defineAccountContract } = require('./identity-account-contract.cjs');

const GUARD_KEY = "x'424753434c4f5544'::bigint";
const state = {};

function databaseUrl(base, name) {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

async function admin(work) {
  const client = new Client({ connectionString: databaseUrl(state.base, 'postgres'), ssl: false });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

async function setup() {
  state.base = runnerDatabase().url;
  state.name = `bg_p9b_${randomBytes(6).toString('hex')}`;
  await admin(client => client.query(`CREATE DATABASE "${state.name}"`));
  state.created = true;
  const url = databaseUrl(state.base, state.name);
  state.pool = new Pool({ connectionString: url, ssl: false, max: 1, connectionTimeoutMillis: 3000 });
  await applyMigrations(state.pool);
  state.epoch = randomBytes(16).toString('hex');
  state.guard = new Client({ connectionString: url, ssl: false,
    application_name: `beatgaler-single-cloud-guard:${state.epoch}` });
  await state.guard.connect();
  await state.guard.query(`SELECT pg_advisory_lock(${GUARD_KEY})`);
  state.keyring = { key: randomBytes(32), keyVersion: 1 };
  state.pepper = randomBytes(32).toString('hex');
}

async function teardown() {
  await state.guard?.end().catch(() => {});
  await state.pool?.end().catch(() => {});
  if (state.created) await admin(client => client.query(`DROP DATABASE IF EXISTS "${state.name}" WITH (FORCE)`));
}

function open() {
  return createPostgresAccounts({ pool: state.pool, transactions: createIdentityTransactions({ pool: state.pool }),
    keyring: state.keyring, signupPepper: state.pepper });
}

const hex = bytes => randomBytes(bytes).toString('hex');
const q = (sql, values) => state.pool.query(sql, values);

const seed = {
  async user({ username, email, password = null, verified = true }) {
    const id = `usr_${hex(8)}`;
    await q(`INSERT INTO users (id, username, username_source, email, password_hash, password_hash_algorithm, password_salt)
      VALUES ($1, $2, 'beatgaler', $3, $4, $5, $6)`, [id, `${username}#${String(Number.parseInt(hex(2), 16) % 10_000)
      .padStart(4, '0')}`, email, password?.hash ?? null, password?.algorithm ?? null, password?.salt ?? null]);
    if (verified && email) {
      await q(`INSERT INTO user_email_verifications (user_id, email_hash, verified_at) VALUES ($1, $2, now())`,
        [id, sha256String(email.trim().toLowerCase())]);
    }
    return id;
  },
  async installation(userId, installationId) {
    await q('INSERT INTO account_installations (installation_id, user_id, linked_at) VALUES ($1, $2, now())',
      [installationId, userId]);
  },
  async vault(userId, { chatId, title }) {
    await q('INSERT INTO vaults (id, user_id, telegram_chat_id, title) VALUES ($1, $2, $3, $4)',
      [`vlt_${hex(8)}`, userId, String(chatId), title]);
  },
  async capability(userId, sessionHash) {
    const hash = hex(32);
    await q(`INSERT INTO direct_capabilities (capability_hash, internal_operation_id, user_id, tenant_id, installation_id,
        auth_session_hash, session_id, generation, vault_scope, operation_type, object_scope, status, issued_at, expires_at)
      VALUES ($1, $2, $3, $3, 'install-capability', $4, 'session', 1, 'vault', 'upload', '{}'::jsonb, 'ACTIVE', now(),
        now() + interval '1 hour')`, [hash, `op_${hex(8)}`, userId, sessionHash]);
    return hash;
  },
  async provider(userId, provider, subject) {
    await q(`INSERT INTO provider_identities (id, user_id, provider, provider_subject, profile)
      VALUES ($1, $2, $3, $4, '{}'::jsonb)`, [`prv_${hex(8)}`, userId, provider, subject]);
  },
  async token(userId, { expired }) {
    const hash = hex(32);
    await q(`INSERT INTO account_tokens (token_hash, user_id, kind, issued_at, expires_at)
      VALUES ($1, $2, 'password_reset', now() - interval '2 hours', now() + ($3::int * interval '1 hour'))`,
    [hash, userId, expired ? -1 : 1]);
    return hash;
  },
};

defineAccountContract({ name: 'postgres', pending: POSTGRES_PENDING, setup, teardown, create: async () => ({
  locks: true,
  port: open(),
  reopen: open,
  seed,
  epoch: state.epoch,
  vaults: createIdentityVaults({ pool: state.pool, transactions: createIdentityTransactions({ pool: state.pool }),
    creationOpen: true }),
  capabilityStatus: async hash => (await q('SELECT status FROM direct_capabilities WHERE capability_hash = $1', [hash]))
    .rows[0]?.status ?? null,
  tokenExists: async hash => (await q('SELECT 1 FROM account_tokens WHERE token_hash = $1', [hash])).rowCount === 1,
}) });
