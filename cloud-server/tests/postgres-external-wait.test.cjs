'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { Pool } = require('pg');
const { createPostgresPool } = require('../postgres-runtime-config');
const { createPersistentCheckoutService } = require('../billing-checkout-persistent');
const { createBillingReconciliationService } = require('../billing-reconciliation');
const { createDurableWebhookInbox } = require('../billing-webhook-durable');
const { createLifecycleWorker } = require('../billing-lifecycle-runtime');
const { createDirectVaultAssignmentStore } = require('../direct-vault-assignment');
const { createNativeTransportProvisioner } = require('../catalog/native-transport-provisioning');
const { createSandboxRunGuard, drainPending, waitForRunSignal } = require('../scripts/polar-sandbox-daily-e2e.cjs');

const provider = { provider: 'polar', environment: 'sandbox' };
const env = {
  BEATGALER_POSTGRES_ENABLED: 'true',
  DATABASE_URL: 'postgres://example.invalid/test',
  BEATGALER_POSTGRES_SSL_MODE: 'disable',
  BEATGALER_POSTGRES_EXTERNAL_WAIT_POOL_MAX: '1',
  BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS: '100',
};
const capacity = /timeout exceeded when trying to connect/;
const empty = { rows: [], rowCount: 0 };
const row = value => ({ rows: [value], rowCount: 1 });

function offlinePool(t, query) {
  class OfflineClient extends EventEmitter {
    _queryable = true;
    connect(done) { done(); }
    end(done) { done(); }
    async query(sql, params = []) { return query(sql.trim(), params, this); }
  }
  class OfflinePool extends Pool {
    constructor(options) { super({ ...options, Client: OfflineClient }); }
  }
  const pool = createPostgresPool(OfflinePool, env, { externalWait: true });
  t.after(() => pool.end());
  return pool;
}

async function whileFull(pool, exercise) {
  const occupied = await pool.connect();
  // pg unrefs its acquisition timeout; the offline client has no socket to keep Node alive.
  const keepAlive = setTimeout(() => {}, 5000);
  try { await exercise(); } finally { clearTimeout(keepAlive); occupied.release(); }
}

function lockQuery(sql) {
  if (sql.includes('pg_advisory_unlock')) return row({ pg_advisory_unlock: true });
  if (sql.includes('pg_try_advisory_lock')) return row({ locked: true });
  if (sql.includes('pg_advisory_lock')) return row({});
}

function unexpected(sql) { assert.fail('Consulta inesperada: ' + sql); }

test('checkout espera capacidad sin pedir el pool principal ni llamar a Polar', async t => {
  let calls = 0;
  let locks = 0;
  const pool = { connect: () => unexpected('principal connect'), query: unexpected };
  const externalWaitPool = offlinePool(t, sql => {
    if (sql.includes('pg_advisory_lock')) locks += 1;
    if (sql.includes("SET state='OPEN'")) return row({ state: 'OPEN', provider_checkout_id: 'checkout_1' });
    return lockQuery(sql) || empty;
  });
  const service = createPersistentCheckoutService({ pool, externalWaitPool,
    allowedCallbackOrigins: ['https://app.example.test'],
    adapter: { ...provider, getCheckoutOffer: id => ({ id }),
      async createCheckout() { calls += 1; return { id: 'checkout_1', url: 'https://sandbox.polar.test/checkout/1' }; } } });
  const input = { user: { id: 'checkout-user' }, request: { offerId: 'paid_entry_monthly_v1', requestId: 'request-123' },
    successUrl: 'https://app.example.test/success', returnUrl: 'https://app.example.test/return' };
  await whileFull(externalWaitPool, async () => {
    await assert.rejects(service.createSession(input), capacity);
    assert.equal(calls, 0);
  });
  assert.equal((await service.createSession(input)).checkoutId, 'checkout_1');
  assert.equal(calls, 1);
  assert.equal(locks, 1);
});

test('conciliación espera capacidad sin pedir el pool principal ni descubrir en Polar', async t => {
  let calls = 0;
  let locks = 0;
  const pool = { connect: () => unexpected('principal connect'), query: unexpected };
  const externalWaitPool = offlinePool(t, sql => {
    if (sql.includes('pg_advisory_lock')) locks += 1;
    if (sql === 'SELECT 1 FROM users WHERE id=$1') return row({});
    return lockQuery(sql) || empty;
  });
  const service = createBillingReconciliationService({ pool, externalWaitPool, lifecycle: {},
    adapter: { ...provider, async listSubscriptionsForUser() { calls += 1; return []; },
      async listOrdersForUser() { calls += 1; return []; } } });
  const input = { userId: 'reconcile-user', reconciliationId: 'reconcile-1' };
  await whileFull(externalWaitPool, async () => {
    await assert.rejects(service.reconcileUser(input), capacity);
    assert.equal(calls, 0);
  });
  assert.equal((await service.reconcileUser(input)).reconciled, true);
  assert.equal(calls, 2);
  assert.equal(locks, 1);
});

test('Direct espera capacidad sin invitar y descarta la sesión si falla el unlock', async t => {
  let calls = 0;
  let membership = 'pending';
  let oldClient;
  const externalWaitPool = offlinePool(t, (sql, _, client) => {
    oldClient = client;
    if (sql.includes('pg_advisory_unlock')) throw Error('unlock failed');
    return lockQuery(sql) || unexpected(sql);
  });
  const vault = () => ({ telegram_chat_id: '-100123', transport_bot_id: 'Bot01', transport_membership_state: membership });
  const pool = { connect: () => unexpected('principal connect'), async query(sql) {
    if (sql.includes('FROM catalog_libraries')) return row({ chat_id: '-100123', telegram_chat_id: '-100123' });
    if (sql.includes('FROM catalog_native_activation')) return row({ transport_bot_ids: '["Bot01"]' });
    if (sql.includes('FROM vaults')) return row(vault());
    if (sql.includes('FROM transport_bots')) return row({ quarantined: false, rotation_pending: false });
    if (sql.includes('UPDATE vaults')) { membership = 'ready'; return row(vault()); }
    return unexpected(sql);
  } };
  const transport = { async ensureCatalogBotMembership({ botId }) { calls += 1; return { ready: true, botId }; } };
  const assignmentStore = createDirectVaultAssignmentStore(pool, externalWaitPool);
  const provisioner = createNativeTransportProvisioner({ pool, assignmentStore, transport });
  const input = { userId: 'direct-user' };
  await whileFull(externalWaitPool, async () => {
    await assert.rejects(provisioner.ensureForUser(input), capacity);
    assert.equal(membership, 'pending');
    assert.equal(calls, 0);
  });
  assert.deepEqual(await provisioner.ensureForUser(input), { ready: true, botId: 'Bot01' });
  assert.equal(calls, 1);
  const replacement = await externalWaitPool.connect();
  replacement.release();
  assert.notEqual(replacement, oldClient);
});

function webhookFixture(t, initial) {
  let event = { event_id: 'event_1', event_type: 'subscription.active', subject_id: 'subscription_1',
    provider: 'polar', provider_environment: 'sandbox', state: 'RECEIVED', attempt_count: 0, ...initial };
  let locks = 0;
  const pool = { async connect() {
    return { async query(sql, params = []) {
      if (sql.includes('SKIP LOCKED')) return ['FAILED', 'RECEIVED'].includes(event.state) ? row(event) : empty;
      if (sql.includes("SET state='PROCESSING'")) {
        event = { ...event, state: 'PROCESSING', attempt_count: event.attempt_count + 1,
          processing_lease_owner: params[3], processing_lease_until: new Date(Date.now() + params[4]), next_attempt_at: null };
        return row(event);
      }
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return empty;
      return unexpected(sql);
    }, release() {} };
  }, async query(sql, params = []) {
    if (sql.includes("SET state='FAILED'")) {
      event = { ...event, state: 'FAILED', processing_lease_owner: null, processing_lease_until: null,
        next_attempt_at: params[6] === null ? null : new Date(Date.now() + params[6]), last_error_code: params[4] };
    }
    if (sql.includes("SET state='FAILED'") || sql.includes('SELECT * FROM billing_webhook_events')) return row(event);
    return unexpected(sql);
  } };
  const externalWaitPool = offlinePool(t, sql => {
    if (sql.includes('pg_try_advisory_lock')) locks += 1;
    if (sql.endsWith('FOR UPDATE')) return row(event);
    if (sql.includes("SET state='PROCESSED'")) {
      event = { ...event, state: 'PROCESSED', processing_lease_owner: null, processing_lease_until: null, next_attempt_at: null };
      return row(event);
    }
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return empty;
    return lockQuery(sql) || unexpected(sql);
  });
  const maxAttempts = 3;
  const inbox = createDurableWebhookInbox({ pool, externalWaitPool, maxAttempts,
    adapter: { ...provider, verifyWebhook() { assert.fail('El evento ya estaba guardado'); } } });
  return { pool, externalWaitPool, inbox, maxAttempts, locks: () => locks };
}

test('webhook conserva el estado y el presupuesto de reintento con el pool lleno durante más de maxAttempts', async t => {
  const { externalWaitPool, inbox, maxAttempts, locks } = webhookFixture(t,
    { state: 'FAILED', attempt_count: 1, next_attempt_at: new Date(0) });
  const before = await inbox.getEvent('event_1');
  let prepares = 0;
  let applied = 0;
  const options = { workerId: 'worker', handlers: { 'subscription.active': {
    prepare() { prepares += 1; }, apply() { applied += 1; },
  } } };
  await whileFull(externalWaitPool, async () => {
    for (let i = 0; i <= maxAttempts; i += 1) {
      await assert.rejects(inbox.processNext(options), capacity);
      assert.deepEqual(await inbox.getEvent('event_1'), before);
    }
    assert.equal(prepares, 0);
    assert.equal(applied, 0);
  });
  const result = await inbox.processNext(options);
  assert.equal(result.state, 'PROCESSED');
  assert.equal(result.attemptCount, before.attemptCount + 1);
  assert.equal(await inbox.processNext(options), null);
  assert.equal(externalWaitPool.idleCount, 1);
  assert.deepEqual([prepares, applied, locks()], [1, 1, 1]);
});

test('un error real del handler consume un intento y programa el reintento', async t => {
  const { inbox } = webhookFixture(t);
  const error = Object.assign(Error('synthetic provider error'), { code: 'TEST_HANDLER_ERROR' });
  await assert.rejects(inbox.processNext({ workerId: 'worker',
    handlers: { 'subscription.active': { prepare() { throw error; }, apply() { assert.fail(); } } } }),
  { code: error.code });
  const failed = await inbox.getEvent('event_1');
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.attemptCount, 1);
  assert.ok(failed.nextAttemptAt);
  assert.equal(failed.leaseOwner, null);
});

test('el worker continúa con las acciones y reintenta el inbox en el ciclo siguiente', async t => {
  const { pool, externalWaitPool, inbox } = webhookFixture(t);
  let actions = 0;
  let applied = 0;
  const errors = [];
  const worker = createLifecycleWorker({ pool, inbox, adapter: provider, pollMs: 100,
    lifecycleFactory: () => ({ handlers: { 'subscription.active': () => { applied += 1; } } }),
    actionWorkerFactory: () => ({ processNext() { actions += 1; } }),
    onError: (area, code) => errors.push([area, code]),
  });
  t.after(() => worker.stop());
  async function until(condition) {
    const deadline = Date.now() + 1500;
    while (!condition() && Date.now() < deadline) await delay(10);
    assert.ok(condition());
  }
  await whileFull(externalWaitPool, async () => {
    worker.start();
    await until(() => actions > 0);
    assert.deepEqual(errors[0], ['inbox', 'BILLING_LIFECYCLE_PROCESS_FAILED']);
    assert.equal(applied, 0);
  });
  await until(() => applied === 1);
  assert.equal((await inbox.getEvent('event_1')).state, 'PROCESSED');
  await worker.stop();
});

test('la pérdida del cerrojo sandbox cancela la espera y deja de iniciar trabajo', async () => {
  const run = createSandboxRunGuard(env.DATABASE_URL, 'TEST_RUN_LOCK_LOST');
  const waiting = assert.rejects(waitForRunSignal(run.signal), { code: 'TEST_RUN_LOCK_LOST' });
  let events = 0;
  let calls = 0;
  const adapter = run.guardAdapter({ createCheckout() { calls += 1; } });
  adapter.createCheckout();
  await drainPending({
    inbox: { processNext() {
      events += 1;
      run.lock.emit('error', new Error('simulated connection loss'));
      return {};
    } },
    actions: { processNext() { assert.fail('El cerrojo ya se perdió'); } },
    lifecycle: { handlers: {} }, workerId: 'guard-test', observe: () => assert.fail('El cerrojo ya se perdió'), onError: assert.fail,
    shouldContinue: () => !run.signal.aborted,
  });
  await waiting;
  assert.throws(() => adapter.createCheckout(), { code: 'TEST_RUN_LOCK_LOST' });
  assert.deepEqual([events, calls], [1, 1]);
});

test('server.js entrega los dos pools distintos a sus consumidores y los cierra', async t => {
  const serverPath = require.resolve('../server');
  const bootstrapPath = require.resolve('../postgres-bootstrap');
  const constructed = [];
  const configured = new Map();
  const stop = new Error('final del arnés de composición');
  let onStartupError;
  const startupError = new Promise(resolve => { onStartupError = resolve; });
  const baseSignal = process.listeners('SIGTERM');
  class FakePool extends EventEmitter {
    constructor(options) { super(); this.options = options; constructed.push(this); }
    async end() { this.closed = true; }
  }
  const configure = name => options => { configured.set(name, options); return { ready: true }; };
  const mocks = {
    dotenv: { config() {} },
    './runtime-env': { getRuntimeEnv: () => ({ ...env, BEATGALER_POSTGRES_POOL_MAX: '2' }), serverEnv: { billingProviderEnvironment: () => 'sandbox' } },
    './state-dir': { assertProductionStateDir() {} },
    './account-route-guards': { createGuardContext: () => ({}) },
    './runtime-operability': { installRuntimeOperability() {}, configureRuntimeDependencies: configure('operability') },
    './security-headers': { installSecurityHeaders() {} },
    './legacy-media-upload-disable': { installLegacyMediaUploadDisable() {} },
    './control-plane-authority': { controlPlaneAuthorityConfig: () => ({ authority: 'json' }) },
    './cloud-boot': { prepareCloudBoot() {}, prepareCloudCatalog() {} },
    './session-authority': { createSessionAuthority() {} },
    './identity-sessions-json': { createJsonSessionPort() {} },
    './catalog/config': { readCatalogConfig: () => ({}) },
    './catalog-assembly': { prepareControlPlaneCutover: async () => ({ authority: 'postgres' }),
      assembleServerCatalog: async ({ ctx }) => { configure('catalog')(ctx); return {}; } },
    './access-grant-runtime': { configure() {} },
    './access-runtime': { configure() {} },
    './operations-runtime': { operationsRuntime: { recordCondition() {} } },
    './direct-persistent-assignment-runtime': { configure: configure('direct') },
    './billing-web-runtime': { configure: configure('billing'), provider: () => provider },
    './billing-web-checkout-runtime': { configure: configure('checkout') },
    './billing-web-portal-runtime': { configure() { return { ready: true }; } },
    './billing-webhook-runtime': { configure: configure('webhook'), current() {} },
    './billing-lifecycle-runtime': { configure() { return { ready: true }; }, async stop() {} },
    './billing-reconciliation-runtime': { configure: configure('reconciliation'), async stop() {} },
    './postgres-installation-claim-coordinator': { createPostgresInstallationClaimCoordinator() { throw stop; } },
  };
  const original = Module._load;
  const passthrough = new Set(['./postgres-bootstrap', './postgres-runtime-config']);
  t.mock.method(Module, '_load', (id, parent, isMain) => {
    if (parent?.filename === bootstrapPath && id === 'pg') return { Pool: FakePool };
    if (parent?.filename === bootstrapPath && id === './postgres-migrations') {
      return { async applyMigrations() {}, async assertKnownMigrations() {} };
    }
    if (parent?.filename === serverPath && !passthrough.has(id)) return mocks[id] || {};
    return original(id, parent, isMain);
  });
  t.mock.method(console, 'error', (message, detail) => {
    if (message.includes('startup failed')) onStartupError(detail);
  });
  const originalExitCode = process.exitCode;
  const baseInterrupt = process.listeners('SIGINT');
  t.after(() => {
    process.exitCode = originalExitCode;
    for (const [signal, previous] of [['SIGTERM', baseSignal], ['SIGINT', baseInterrupt]]) {
      for (const listener of process.listeners(signal)) {
        if (!previous.includes(listener)) process.removeListener(signal, listener);
      }
    }
  });
  require(serverPath);
  assert.equal(await startupError, stop.message);
  assert.equal(constructed.length, 2);
  const [principal, externalWaitPool] = constructed;
  assert.equal(principal.options.max, 2);
  assert.equal(externalWaitPool.options.max, 1);
  assert.equal(externalWaitPool.options.application_name, 'beatgaler-cloud-external-wait');
  assert.equal(configured.get('operability').pool, principal);
  for (const name of ['direct', 'catalog', 'checkout', 'webhook', 'reconciliation']) {
    assert.equal(configured.get(name).pool, principal, name);
    assert.equal(configured.get(name).externalWaitPool, externalWaitPool, name);
  }
  const shutdown = process.listeners('SIGTERM').find(listener => !baseSignal.includes(listener));
  shutdown();
  await delay(0);
  assert.deepEqual(constructed.map(pool => pool.closed), [true, true]);
});

