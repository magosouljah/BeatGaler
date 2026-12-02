'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Client, Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { createPendingSignupService } = require('../pending-signup-service');
const { digest, createPendingSignupRuntime } = require('../pending-signup-runtime');
const { createSignupActivationCoordinator, stableUserId } = require('../signup-activation-coordinator');
const { statusForUser } = require('../email-verification-authority');
const { createPostgresSessionPort } = require('../identity-store');
const { createSessionAuthority } = require('../session-authority');
const { createUserStorageLifecycle } = require('../user-storage-lifecycle');
const { RPCError } = require('telegram/errors');
const execFileAsync = promisify(execFile);

function databaseUrl(base, database) {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

async function main() {
  const base = String(process.env.DATABASE_URL || '');
  if (!base) throw new Error('DATABASE_URL is required for signup activation PostgreSQL integration.');
  const name = `beatgaler_activation_ci_${crypto.randomBytes(5).toString('hex')}`;
  const admin = new Pool({ connectionString: databaseUrl(base, 'postgres'), ssl: false, max: 1 });
  let poolA;
  let poolB;
  let poolC;
  const originalLoad = Module._load;
  const groups = new Map();
  const telegram = { sends: 0, creates: 0, failure: null };
  let nextChannel = 200000;
  let otherRenewals = 0;

  class CreateChannel { constructor(input) { Object.assign(this, input); } }
  class EditForumTopic { constructor(input) { Object.assign(this, input); } }
  class UpdatePinnedForumTopic { constructor(input) { Object.assign(this, input); } }
  class FakeTelegramClient {
    constructor(_session, _id, _hash, { networkSocket }) {
      this.socket = new networkSocket();
    }
    setLogLevel() {}
    async connect() { await this.socket.connect(); }
    async disconnect() {}
    destroy = this.disconnect;
    async getDialogs() { return Object.assign([...groups.values()].map(entity => ({ entity })), { total: groups.size }); }
    iterDialogs() {
      const total = groups.size;
      return {
        total,
        async *[Symbol.asyncIterator]() { for (const entity of groups.values()) yield { entity }; },
      };
    }
    async invoke(request) {
      if (!(request instanceof CreateChannel)) return {};
      this.socket.write(Buffer.alloc(0));
      telegram.sends += 1;
      if (telegram.failure === 'rejected') {
        telegram.failure = null;
        throw new RPCError('CHANNELS_TOO_MUCH', { className: 'channels.CreateChannel' }, 400);
      }
      if (telegram.failure === 'during') {
        telegram.failure = null;
        throw new Error('injected Telegram CreateChannel failure');
      }
      telegram.creates += 1;
      const entity = { id: ++nextChannel, title: request.title, className: 'Channel', creator: true,
        megagroup: true, forum: true };
      groups.set(entity.id, entity);
      if (telegram.failure === 'after-create') {
        telegram.failure = null;
        throw new Error('injected lost Telegram CreateChannel response');
      }
      return { chats: [entity] };
    }
  }
  Module._load = function(request, parent, isMain) {
    if (request === 'telegram') return { TelegramClient: FakeTelegramClient,
      extensions: { PromisedNetSockets: class { connect() {} write() {} close() {} } },
      Api: { updates: { GetState: class {} }, channels: { CreateChannel, EditForumTopic, UpdatePinnedForumTopic } } };
    if (request === 'telegram/sessions') return { StringSession: class {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  process.env.BEATGALER_MASTER_SESSION = 'activation-test-session';
  process.env.TELEGRAM_API_ID = '12345';
  process.env.TELEGRAM_API_HASH = 'activation-test-hash';
  const masterStorage = require('../master-storage');
  const pepper = 'activation-integration-pepper-32-bytes';
  const continuation = 'sc_activation_test';
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-activation-pg-'));
  const activeFaults = new Map();
  const counters = new Map();

  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = databaseUrl(base, name);
    poolA = new Pool({ connectionString: url, ssl: false, max: 8 });
    poolB = new Pool({ connectionString: url, ssl: false, max: 8 });
    await applyMigrations(poolA);
    const runtime = createPendingSignupRuntime({ pool: poolA,
      keyring: { key: Buffer.alloc(32, 7), keyVersion: 1 },
      env: { BEATGALER_SIGNUP_PEPPER: pepper } });
    const service = createPendingSignupService({ pool: poolA, runtime,
      env: { BEATGALER_SIGNUP_PEPPER: pepper } });

    async function seed(signupId, { installation = true, installationId = null } = {}) {
      await poolA.query(`INSERT INTO pending_signups(
        id,email_normalized,username_base,password_hash,password_salt,installation_id,
        continuation_hash,link_token_hash,manual_code_hash,challenge_expires_at,status,verified_at,expires_at
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '1 hour','VERIFIED',now(),now()+interval '1 day')`, [
        signupId, `${signupId}@example.com`, `user${signupId.slice(-4)}`, 'a'.repeat(64), 'b'.repeat(32),
        installation ? (installationId || `install_${signupId}`) : null, digest(pepper, 'continuation', continuation),
        'c'.repeat(64), 'd'.repeat(64),
      ]);
    }

    function coordinator(pool, signupId) {
      const counts = counters.get(signupId) || { sessions: 0, binds: 0 };
      counters.set(signupId, counts);
      let local = null;
      let activeObserved = false;
      async function assertReserved() {
        const { installation_id: installationId } = (await poolA.query('SELECT installation_id FROM pending_signups WHERE id=$1',
          [signupId])).rows[0];
        const current = installationId && await installationRow(installationId);
        assert.ok(!installationId || current?.user_id === stableUserId(signupId)
          || (current?.reserved_by === `signup:${signupId}` && current.live),
        'an activation must hold its reservation before it creates anything');
      }
      const bridge = {
        adoptOrCreatePasswordUser(input) {
          local = { id: input.id, username: input.username, email: input.email,
            passwordHash: input.passwordHash, passwordSalt: input.passwordSalt };
        },
        adoptAuthoritativeUser(input) {
          local = { id: input.id, username: input.username, email: input.email,
            passwordHash: input.passwordHash, passwordSalt: input.passwordSalt };
          assert.deepEqual(Object.keys(input).filter(name => name.startsWith('storage')), []);
        },
        async ensureStorage(_userId, options) {
          assert.ok(local, 'user must be adopted before Telegram');
          return storage.ensureAssigned(local, { ...options, beforeCreate: async input => {
            await options.beforeCreate(input);
            await assertReserved(); // The coordinator renewed right before.
            if (activeFaults.get(signupId) === 'before-vault') {
              activeFaults.delete(signupId);
              throw new Error('injected crash after user before vault');
            }
          } });
        },
        async createSession(userId) {
          assert.equal(activeObserved, true, 'a session must never be created before durable ACTIVE');
          if (activeFaults.get(signupId) === 'after-active') {
            activeFaults.delete(signupId);
            throw new Error('injected crash after ACTIVE before session');
          }
          assert.equal(userId, local?.id, 'session requires adopted user');
          const token = await sessions.issue({ userId });
          counts.sessions += 1;
          return token;
        },
        async publicPayload(_userId, token) { return { token }; },
      };
      async function flushAuthority() {
        if (!local) return;
        await pool.query(`INSERT INTO users(id,username,username_source,email,password_hash,password_hash_algorithm,password_salt)
          VALUES($1,$2,'beatgaler',$3,$4,'scrypt',$5) ON CONFLICT(id) DO NOTHING`,
        [local.id, local.username, local.email, local.passwordHash, local.passwordSalt]);
        if (activeFaults.get(signupId) === 'deleted' && await sessions.vaults.read(local.id)) {
          activeFaults.delete(signupId);
          await (pool === poolA ? poolB : poolA).query(`INSERT INTO account_tombstones(user_id, source, deleted_at)
            VALUES ($1, 'ACCOUNT_DELETE', now())`, [local.id]);
        }
        if (activeFaults.get(signupId) === 'after-vault-flush' && await sessions.vaults.read(local.id)) {
          activeFaults.delete(signupId);
          throw new Error('injected crash after vault persistence before ledger DONE');
        }
      }
      const sessions = createSessionAuthority(createPostgresSessionPort({ pool, flush: flushAuthority, vaultCreationOpen: true }));
      const storage = createUserStorageLifecycle({
        ...masterStorage, validateStoredChatId: Number, storageGroupLimit: 450, vaults: sessions.vaults,
        ensureEmptyIndexForStorage: async () => null, logger: { warn() {} },
      });
      const installations = { ...sessions.installations,
        // Counted, so that this check cannot stop another case first. It is asserted at the end.
        renew(input) { otherRenewals += 1; return sessions.installations.renew(input); },
        async linkNewAccount(input) {
          assert.ok(await sessions.vaults.read(input.userId));
          counts.binds += 1;
          await sessions.installations.linkNewAccount(input);
          if (activeFaults.get(signupId) === 'after-installation') {
            activeFaults.delete(signupId);
            throw new Error('injected crash after installation persistence before ledger DONE');
          }
        },
      };
      const wrappedService = { ...service,
        async setActivationState(id, status, options) {
          if (status === 'PROVISIONING') await assertReserved(); // Right after the claim, before the account.
          if (status === 'ACTIVE' && activeFaults.get(signupId) === 'before-active') {
            activeFaults.delete(signupId);
            throw new Error('injected crash after provisioning before ACTIVE');
          }
          const result = await service.setActivationState(id, status, options);
          if (status === 'ACTIVE') activeObserved = true;
          return result;
        },
      };
      return createSignupActivationCoordinator({
        pool, service: wrappedService, getBridge: () => bridge, flushAuthority,
        installations,
        staleMs: 60_000,
      });
    }

    const installationRow = async installationId => (await poolA.query(`SELECT user_id, reserved_by,
      reserved_until > clock_timestamp() AS live FROM account_installations WHERE installation_id=$1`, [installationId])).rows[0] ?? null;

    async function assertDurable(signupId, { sessions = 1 } = {}) {
      const id = stableUserId(signupId);
      assert.equal((await poolA.query('SELECT count(*)::int AS n FROM users WHERE id=$1', [id])).rows[0].n, 1);
      assert.equal((await statusForUser(poolA, id)).email_verified, true);
      assert.equal((await poolA.query('SELECT count(*)::int AS n FROM users WHERE lower(email)=lower($1)',
        [`${signupId}@example.com`])).rows[0].n, 1);
      assert.equal((await poolA.query('SELECT count(*)::int AS n FROM vaults WHERE user_id=$1', [id])).rows[0].n, 1);
      const own = [...groups.values()].filter(group => group.title.endsWith(`[BG:${id}]`));
      assert.equal(own.length, 1);
      assert.equal((await poolA.query('SELECT telegram_chat_id FROM vaults WHERE user_id=$1', [id])).rows[0].telegram_chat_id,
        `-100${own[0].id}`);
      assert.equal((await poolA.query("SELECT count(*)::int AS n FROM entitlements WHERE user_id=$1 AND source='welcome'", [id])).rows[0].n, 0);
      assert.equal((await poolA.query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1', [id])).rows[0].n, sessions);
      assert.equal((await poolA.query('SELECT status FROM pending_signups WHERE id=$1', [signupId])).rows[0].status, 'ACTIVE');
      const ledger = await poolA.query("SELECT step,state FROM auth_provisioning_ledger WHERE signup_id=$1 AND step IN ('user','vault','installation')", [signupId]);
      assert.deepEqual(ledger.rows.map(row => `${row.step}:${row.state}`).sort(),
        ['installation:DONE', 'user:DONE', 'vault:DONE']);
      assert.deepEqual(await installationRow(`install_${signupId}`), { user_id: id, reserved_by: null, live: null });
    }

    // Exercise the real pending runtime and verification transition without
    // SES. Neither the pending row nor a verified code creates a user or vault.
    const begun = await service.begin({ email: 'flow@example.com', usernameBase: 'flowuser',
      password: 'password-123', installationId: 'install_flow' });
    assert.equal(begun.created, true);
    const flowUserId = stableUserId(begun.signup_id);
    const beforeVerify = await poolA.query('SELECT count(*)::int AS n FROM users WHERE id=$1', [flowUserId]);
    assert.equal(beforeVerify.rows[0].n, 0);
    const delivery = await runtime.claimDelivery();
    assert.equal(delivery.row.signup_id, begun.signup_id);
    await runtime.completeDelivery(delivery.row.id, { ok: true });
    const verified = await service.verify({ signupId: begun.signup_id,
      continuationSecret: begun.continuation_secret, challenge: delivery.secret.manual_code });
    assert.equal(verified.status, 'VERIFIED');
    assert.equal((await poolA.query('SELECT count(*)::int AS n FROM users WHERE id=$1', [flowUserId])).rows[0].n, 0);
    assert.equal((await poolA.query('SELECT count(*)::int AS n FROM vaults WHERE user_id=$1', [flowUserId])).rows[0].n, 0);
    assert.equal((await poolA.query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1', [flowUserId])).rows[0].n, 0);
    const flowActive = await coordinator(poolA, begun.signup_id).activate({ signupId: begun.signup_id,
      continuationSecret: begun.continuation_secret });
    assert.equal(flowActive.status, 'ACTIVE');
    assert.equal(flowActive.user_id, flowUserId);
    assert.equal((await poolA.query('SELECT count(*)::int AS n FROM vaults WHERE user_id=$1', [flowUserId])).rows[0].n, 1);

    const cases = [
      ['psu_before_vault', 'before-vault'],
      ['psu_during_telegram', 'during-telegram'],
      ['psu_rejected_telegram', 'rejected-telegram'],
      ['psu_after_telegram', 'after-telegram'],
      ['psu_after_vault_flush', 'after-vault-flush'],
      ['psu_after_installation', 'after-installation'],
      ['psu_before_active', 'before-active'],
      ['psu_after_active', 'after-active'],
    ];
    for (const [signupId, fault] of cases) {
      await seed(signupId);
      const sendsBefore = telegram.sends;
      if (fault === 'during-telegram') telegram.failure = 'during';
      else if (fault === 'rejected-telegram') telegram.failure = 'rejected';
      else if (fault === 'after-telegram') telegram.failure = 'after-create';
      else activeFaults.set(signupId, fault);
      const first = coordinator(poolA, signupId);
      await assert.rejects(first.activate({ signupId, continuationSecret: continuation }), error => {
        assert.match(error.message, fault === 'rejected-telegram' ? /CHANNELS_TOO_MUCH/ : /injected/);
        if (fault === 'during-telegram' || fault === 'after-telegram') {
          assert.equal(error.creationOutcome, 'uncertain');
        }
        if (fault === 'rejected-telegram') assert.equal(error.creationOutcome, 'definitive_rejection');
        return true;
      });
      const attempts = async () => (await poolA.query('SELECT attempt_id, created_chat_id FROM vault_creations WHERE user_id=$1',
        [stableUserId(signupId)])).rows;
      // A definitive rejection cancels its attempt, so the same signup can create. An uncertain send never does.
      if (fault === 'rejected-telegram') assert.deepEqual(await attempts(), []);
      if (fault === 'during-telegram') {
        const before = await attempts();
        assert.deepEqual(before.map(attempt => attempt.created_chat_id), [null]);
        for (const pool of [poolA, poolB]) {
          await assert.rejects(coordinator(pool, signupId).activate({ signupId, continuationSecret: continuation }), error => {
            assert.match(error.message, /has not been confirmed yet/);
            assert.equal(error.code, undefined);
            return true;
          });
          assert.equal((await poolA.query('SELECT status FROM pending_signups WHERE id=$1', [signupId])).rows[0].status, 'RETRYABLE');
        }
        assert.deepEqual(await attempts(), before);
        assert.equal(telegram.sends, sendsBefore + 1, 'a generic failure must never send again');
        // Telegram did create it: only finding the group resolves the attempt.
        const id = ++nextChannel;
        groups.set(id, { id, title: `late [BG:${stableUserId(signupId)}]`, className: 'Channel', creator: true, megagroup: true, forum: true });
      }
      const afterFailure = await poolA.query('SELECT status FROM pending_signups WHERE id=$1', [signupId]);
      assert.equal(afterFailure.rows[0].status, fault === 'after-active' ? 'ACTIVE' : 'RETRYABLE');
      // A failed attempt releases its reservation. A link that was already committed stays.
      const linked = ['after-installation', 'before-active', 'after-active'].includes(fault);
      assert.deepEqual(await installationRow(`install_${signupId}`),
        linked ? { user_id: stableUserId(signupId), reserved_by: null, live: null } : null, fault);
      assert.equal((await poolA.query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1', [stableUserId(signupId)])).rows[0].n, 0);
      const recovered = fault === 'after-telegram'
        ? await (async () => {
          const worker = path.join(__dirname, 'signup-activation-postgres.worker.cjs');
          const result = await execFileAsync(process.execPath, [worker], {
            env: { ...process.env, DATABASE_URL: url, TEST_SIGNUP_ID: signupId,
              TEST_TELEGRAM_GROUPS: JSON.stringify([...groups.values()]) },
            timeout: 20_000,
          });
          const output = JSON.parse(result.stdout);
          assert.equal(output.createAttempts, 0, 'restart must reuse the Telegram group created before the crash');
          return { status: output.status, user_id: output.userId };
        })()
        : await coordinator(poolB, signupId).activate({ signupId, continuationSecret: continuation });
      assert.equal(recovered.status, 'ACTIVE');
      assert.equal(telegram.sends, sendsBefore + (fault === 'rejected-telegram' ? 2 : 1), `${fault}: sends`);
      await assertDurable(signupId, { sessions: fault === 'after-active' ? 0 : 1 });
      if (fault === 'after-active') {
        assert.equal((await statusForUser(poolB, stableUserId(signupId))).email_verified, true,
          'ACTIVE retry must retain durable PostgreSQL verification');
      }
      if (fault === 'after-installation') {
        assert.equal(counters.get(signupId).binds, 2, 'installation replay must converge to one durable owner');
      }
    }

    // Kill an actual Node process after the mocked Telegram transport accepts
    // CreateChannel. PostgreSQL still says PROVISIONING/RUNNING. A restarted
    // process must find that external group instead of issuing CreateChannel.
    const killedId = 'psu_killed_telegram';
    await seed(killedId);
    activeFaults.set(killedId, 'before-vault');
    await assert.rejects(coordinator(poolA, killedId).activate({ signupId: killedId,
      continuationSecret: continuation }), /injected crash after user/);
    const groupFile = path.join(stateRoot, 'telegram-after-process-death.json');
    const worker = path.join(__dirname, 'signup-activation-postgres.worker.cjs');
    await assert.rejects(execFileAsync(process.execPath, [worker], {
      env: { ...process.env, DATABASE_URL: url, TEST_SIGNUP_ID: killedId,
        TEST_TELEGRAM_GROUPS: JSON.stringify([...groups.values()]),
        TEST_TELEGRAM_GROUP_FILE: groupFile, TEST_CRASH_AFTER_TELEGRAM: '1' },
      timeout: 20_000,
    }), error => error?.code === 82);
    const createdBeforeDeath = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
    const orphan = createdBeforeDeath.at(-1);
    groups.set(orphan.id, orphan);
    assert.equal((await poolA.query('SELECT status FROM pending_signups WHERE id=$1', [killedId])).rows[0].status,
      'PROVISIONING');
    assert.equal((await poolA.query("SELECT state FROM auth_provisioning_ledger WHERE signup_id=$1 AND step='vault'",
      [killedId])).rows[0].state, 'RUNNING');
    assert.equal((await poolA.query('SELECT count(*)::int AS n FROM vaults WHERE user_id=$1',
      [stableUserId(killedId)])).rows[0].n, 0);
    // The dead process never released its reservation. The same signup resumes with it, without waiting for it to expire.
    assert.deepEqual(await installationRow(`install_${killedId}`), { user_id: null, reserved_by: `signup:${killedId}`, live: true });
    await poolA.query("UPDATE pending_signups SET updated_at=now()-interval '2 minutes' WHERE id=$1", [killedId]);
    assert.equal(await service.recoverStaleActivations({ staleMs: 60_000 }), 1);
    const { installations: authority } = createSessionAuthority(createPostgresSessionPort({ pool: poolB, flush: async () => {} }));
    assert.equal(await authority.reserve({ installationId: `install_${killedId}`, token: `signup:${killedId}`,
      userId: stableUserId(killedId), ttlMs: 60_000 }), 'reserved', 'the same live token must reserve again');
    const restartedWorker = await execFileAsync(process.execPath, [worker], {
      env: { ...process.env, DATABASE_URL: url, TEST_SIGNUP_ID: killedId,
        TEST_TELEGRAM_GROUPS: JSON.stringify([...groups.values()]) },
      timeout: 20_000,
    });
    assert.equal(JSON.parse(restartedWorker.stdout).createAttempts, 0);
    await assertDurable(killedId);

    const concurrentId = 'psu_concurrent';
    await seed(concurrentId);
    const [one, two] = await Promise.all([
      coordinator(poolA, concurrentId).activate({ signupId: concurrentId, continuationSecret: continuation }),
      coordinator(poolB, concurrentId).activate({ signupId: concurrentId, continuationSecret: continuation }),
    ]);
    assert.equal(one.status, 'ACTIVE');
    assert.equal(two.status, 'ACTIVE');
    assert.equal(one.user_id, two.user_id);
    await assertDurable(concurrentId);
    assert.equal(counters.get(concurrentId).sessions, 1);

    // Another process deletes the account after `assign` and before the durability read. The vault row still exists, but it
    // is not the vault of a live account.
    const deletedId = 'psu_deleted_vault';
    await seed(deletedId);
    activeFaults.set(deletedId, 'deleted');
    const sendsBeforeDelete = telegram.sends;
    for (const code of ['AUTH_VAULT_DURABILITY_FAILED', 'SESSION_INVALID']) {
      await assert.rejects(coordinator(poolA, deletedId).activate({ signupId: deletedId, continuationSecret: continuation }),
        error => error?.code === code, `a deleted account must fail with ${code}`);
      assert.equal(activeFaults.has(deletedId), false);
      assert.equal((await poolA.query("SELECT state FROM auth_provisioning_ledger WHERE signup_id=$1 AND step='vault'",
        [deletedId])).rows[0].state, 'RETRYABLE', 'a deleted account is never DONE');
      assert.equal((await poolA.query('SELECT status FROM pending_signups WHERE id=$1', [deletedId])).rows[0].status, 'RETRYABLE');
    }
    assert.equal((await poolA.query('SELECT 1 FROM vaults WHERE user_id=$1', [stableUserId(deletedId)])).rowCount, 1);
    assert.equal((await poolA.query('SELECT 1 FROM auth_sessions WHERE user_id=$1', [stableUserId(deletedId)])).rowCount, 0);
    assert.equal(await installationRow(`install_${deletedId}`), null);
    assert.equal(telegram.sends, sendsBeforeDelete + 1);

    const ownerId = 'psu_install_owner';
    const rejectedId = 'psu_install_conflict';
    await seed(ownerId, { installationId: 'install_shared_activation' });
    await seed(rejectedId, { installationId: 'install_shared_activation' });
    assert.equal((await coordinator(poolA, ownerId).activate({ signupId: ownerId,
      continuationSecret: continuation })).status, 'ACTIVE');
    await assert.rejects(coordinator(poolB, rejectedId).activate({ signupId: rejectedId,
      continuationSecret: continuation }), error => error?.code === 'INSTALLATION_CONFLICT');
    assert.equal((await poolA.query('SELECT count(*)::int AS n FROM users WHERE id=$1',
      [stableUserId(rejectedId)])).rows[0].n, 0, 'conflicting installation must fail before user creation');
    assert.equal((await poolA.query('SELECT count(*)::int AS n FROM vaults WHERE user_id=$1',
      [stableUserId(rejectedId)])).rows[0].n, 0, 'conflicting installation must fail before Telegram');
    assert.equal((await poolA.query('SELECT status FROM pending_signups WHERE id=$1', [rejectedId])).rows[0].status,
      'CANCELLED');
    // Another flow's reservation is retryable: nothing is created while it lasts, and the same signup works afterwards.
    const busyId = 'psu_install_busy';
    await seed(busyId);
    const reservation = { installationId: `install_${busyId}`, token: 'oauth:rival-flow' };
    assert.equal(await authority.reserve(reservation), 'reserved');
    await assert.rejects(coordinator(poolA, busyId).activate({ signupId: busyId,
      continuationSecret: continuation }), error => error?.code === 'INSTALLATION_CLAIM_BUSY');
    assert.equal((await poolA.query('SELECT count(*)::int AS n FROM users WHERE id=$1', [stableUserId(busyId)])).rows[0].n, 0);
    // H9 (main 88122fb): solo la activación que reclamó la fila la devuelve a RETRYABLE. La reserva se rechaza antes del
    // reclamo, así que el alta sigue en VERIFIED, que también se puede activar (abajo).
    assert.equal((await poolA.query('SELECT status FROM pending_signups WHERE id=$1', [busyId])).rows[0].status, 'VERIFIED');
    assert.equal((await installationRow(`install_${busyId}`)).reserved_by, reservation.token);
    assert.equal(await authority.release(reservation), true);
    assert.equal((await coordinator(poolA, busyId).activate({ signupId: busyId,
      continuationSecret: continuation })).status, 'ACTIVE');
    await assertDurable(busyId);

    // The client that held the activation lock never returns to the pool with a transaction or a lock. Faults are not
    // sent to PostgreSQL, so its connection stays alive. `refuse` sees only that client.
    poolC = new Pool({ connectionString: url, ssl: false, max: 4 });
    let refuse = () => {};
    let lockPid = null;
    const connect = poolC.connect.bind(poolC);
    poolC.connect = callback => (callback ? connect(callback) : connect().then(client => {
      client.query = (...args) => {
        const [sql, values] = args;
        const key = String(values?.[0]);
        if (key.startsWith('signup-activation:') && sql.includes('pg_advisory_lock')) lockPid = client.processID;
        if (client.processID !== lockPid) return Client.prototype.query.apply(client, args);
        const replacement = refuse(String(sql), key);
        if (replacement === 'not sent') return Promise.reject(new Error('injected: statement not sent'));
        return Client.prototype.query.apply(client, replacement ? [replacement] : args);
      };
      return client;
    }));
    const eventually = async (query, values) => {
      for (let i = 0; i < 100; i += 1) {
        if ((await poolA.query(query, values)).rowCount === 0) return true;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return false;
    };
    for (const [id, fault, expected, reserved] of [
      // A real error aborts the claim, and its ROLLBACK never arrives: the transaction is still open.
      ['psu_dirty_rollback', (sql) => (sql.startsWith("UPDATE pending_signups SET status='ACTIVATING'") ? 'SELECT 1/0'
        : sql === 'ROLLBACK' && 'not sent'), { code: '22012' }, true],
      ['psu_dirty_unlock', (sql, key) => sql.includes('pg_advisory_unlock') && key.startsWith('signup-activation:') && 'not sent',
        /injected crash after user/, false],
    ]) {
      await seed(id);
      if (!reserved) activeFaults.set(id, 'before-vault');
      refuse = fault;
      lockPid = null;
      await assert.rejects(coordinator(poolC, id).activate({ signupId: id, continuationSecret: continuation }), expected);
      refuse = () => {};
      assert.ok(Number.isInteger(lockPid), id);
      assert.equal(await eventually('SELECT 1 FROM pg_stat_activity WHERE pid=$1', [lockPid]), true, `${id}: the client was reused`);
      assert.equal((await poolA.query('SELECT status FROM pending_signups WHERE id=$1', [id])).rows[0].status,
        reserved ? 'VERIFIED' : 'RETRYABLE');
      assert.equal((await installationRow(`install_${id}`))?.reserved_by ?? null, reserved ? `signup:${id}` : null);
      assert.equal((await coordinator(poolB, id).activate({ signupId: id, continuationSecret: continuation })).status, 'ACTIVE');
      await assertDurable(id);
    }
    // If only the username unlock fails, the last unlock also frees that lock and the client is reused.
    const usernameId = 'psu_dirty_username';
    await seed(usernameId);
    refuse = (sql, key) => sql.includes('pg_advisory_unlock') && key.startsWith('identity-username:') && 'not sent';
    lockPid = null;
    assert.equal((await coordinator(poolC, usernameId).activate({ signupId: usernameId,
      continuationSecret: continuation })).status, 'ACTIVE');
    refuse = () => {};
    assert.ok(Number.isInteger(lockPid));
    assert.equal(await eventually("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=$1", [lockPid]), true,
      'the pool received a client that holds the username lock');
    assert.equal((await poolA.query('SELECT 1 FROM pg_stat_activity WHERE pid=$1', [lockPid])).rowCount, 1);
    await assertDurable(usernameId);
    assert.deepEqual((await poolA.query('SELECT state_key FROM runtime_compat_state')).rows, []);
    assert.equal(otherRenewals, 0, 'the activation renews only with the connection that holds its lock');
    console.log('signup activation PostgreSQL fault injection: PASS');
  } finally {
    Module._load = originalLoad;
    if (poolA) await poolA.end();
    if (poolB) await poolB.end();
    if (poolC) await poolC.end();
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`).catch(() => {});
    await admin.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
