"use strict";

require('dotenv').config({ quiet: true });
const { getRuntimeEnv, serverEnv } = require('./runtime-env');
const express = require("express");
const { prepareCloudBoot, prepareCloudCatalog } = require("./cloud-boot");
const { createGuardContext } = require("./account-route-guards");
const { installLegacyMediaUploadDisable } = require("./legacy-media-upload-disable");
const { installHttpContainment } = require("./http-containment");
const { STATE_DIR, assertProductionStateDir } = require("./state-dir");
const { installDirectCapabilityBoundary } = require("./direct-capability-boundary");
const { installSensitiveAuthCapabilityRevocation } = require("./sensitive-auth-capability-revocation");
const { installSessionSecurity } = require("./session-security");
const { createSessionAuthority } = require("./session-authority");
const { createJsonSessionPort } = require("./identity-sessions-json");
const { installAccountLifecycle } = require("./account-lifecycle");
const { createPostgresAccountTombstones } = require("./account-tombstones");
const { installAuthPublicRegistrationHardening } = require("./auth-public-registration-hardening");
const { installSensitiveAuthContainment } = require("./sensitive-auth-containment");
const { installDurableAuthAbuseControls } = require("./auth-durable-abuse-controls");
const { createPendingSignupRuntime } = require("./pending-signup-runtime");
const { createPendingSignupService } = require("./pending-signup-service");
const { installPendingSignupBoundary } = require("./pending-signup-boundary");
const { createSignupActivationCoordinator } = require("./signup-activation-coordinator");
const { createProviderIdentityAuthority } = require("./provider-identity-authority");
const { createAuthDeliveryWorker } = require("./auth-delivery-worker");
const { createStagedEmailChange, createStagedEmailChangeNoticeWorker } = require("./staged-email-change");
const { installStagedEmailChangeRoutes } = require("./staged-email-change-routes");
const { resolveSecretEnvelopeKeyring } = require("./secret-envelope-provider");
const { installLifecyclePasswordAuthority } = require("./account-lifecycle-password-authority");
const { installLifecycleRequestGuard } = require("./account-lifecycle-request-guard");
const { createSesEmailNotifier } = require("./account-email-ses");
const { applyD8RoResolutions, d8LifecycleEnv } = require("./d8-ro-resolutions");
const { installProductiveTempAuthBoundary } = require("./productive-temp-auth-boundary");
const { installSecurityHeaders } = require("./security-headers");
const { installAuthAbuseControls } = require("./auth-abuse-controls");
const { postgresConfig } = require("./postgres-runtime-config");
const { createQueuePool, openPostgresPools, installPostgresShutdown } = require("./postgres-bootstrap");
const { acquireSingleCloudGuard } = require("./single-cloud-guard");
const { bootAccountAuthority } = require("./cloud-authority-boot");
const { createIdentityAuthority, signupPepperFrom } = require("./identity-authority");
const { createPortAlerts } = require("./identity-port-alerts");
const { publicRegistrationOpen } = require("./auth-public-registration-hardening");
const accessGrants = require("./access-grant-runtime");
const accessRuntime = require("./access-runtime");
const webBillingRuntime = require("./billing-web-runtime");
const webCheckoutRuntime = require("./billing-web-checkout-runtime");
const webPortalRuntime = require("./billing-web-portal-runtime");
const webhookRuntime = require("./billing-webhook-runtime");
const lifecycleRuntime = require("./billing-lifecycle-runtime");
const reconciliationRuntime = require("./billing-reconciliation-runtime");
const { installRuntimeOperability, configureRuntimeDependencies } = require("./runtime-operability");
const { operationsRuntime } = require('./operations-runtime');
const directPersistentAssignments = require("./direct-persistent-assignment-runtime");

const { prepareControlPlaneCutover, assembleServerCatalog } = require("./catalog-assembly");
const { readCatalogConfig } = require("./catalog/config");

const guardContext = createGuardContext();
installRuntimeOperability(guardContext, { env: getRuntimeEnv() });
installSecurityHeaders(guardContext);
installLegacyMediaUploadDisable(guardContext);

async function start(boot) {
  assertProductionStateDir(getRuntimeEnv());
  const pgConfig = postgresConfig(getRuntimeEnv());
  let pool = null;
  let externalWaitPool = null;
  let queuePool = null;
  let authDeliveryWorker = null;
  let emailChangeNoticeWorker = null;
  let catalogGatewayRuntime = null;
  let closePostgres;
  let singleCloudGuard;
  let stopping = false;

  let identityAuthority = null;
  if (pgConfig.enabled) {
    // E5 · P10 (cloud-authority-boot.js): exclusion → lock + epoch → schema and P7 preflight → migrate (0047) →
    // exact schema and tombstones → compose the PostgreSQL account authority. Nothing migrates before the lock, and
    // `json` or PostgreSQL unavailable stop here, before anything listens.
    const runtime = guardContext.entries.runtime;
    const env = getRuntimeEnv();
    const portAlerts = createPortAlerts({ sink: event => console.error(`[identity] ${JSON.stringify(event)}`) });
    const booted = await bootAccountAuthority({
      env,
      openPools: () => openPostgresPools({ env }),
      acquireGuard: ({ onLost }) => acquireSingleCloudGuard(pgConfig, { onLost }),
      migrate: async (migrationPool, migrations) => {
        try {
          return await require("./postgres-migrations").applyMigrations(migrationPool, migrations);
        } catch (error) {
          operationsRuntime.recordCondition('migration_failure');
          throw error;
        }
      },
      compose: async ({ pool: authorityPool, epoch }) => createIdentityAuthority({
        pool: authorityPool, epoch,
        keyring: await resolveSecretEnvelopeKeyring(env),
        signupPepper: signupPepperFrom(env),
        vaultCreationOpen: env.BEATGALER_VAULT_CREATION === 'open',
        providerRegistrationOpen: publicRegistrationOpen(env),
        alert: portAlerts.alert,
      }),
      // The authority is already closed (P5 empty, no new transaction) when this runs: drain HTTP and exit.
      onLost: () => {
        console.error('[control-plane] STOP-ENV CLOUD_AUTHORITY_LOCK_LOST');
        process.exitCode = 1;
        if (runtime.shutdown) {
          runtime.shutdown('CLOUD_AUTHORITY_LOCK_LOST');
        } else {
          // Durante el arranque todavía no existe un servidor HTTP que pueda drenar.
          setTimeout(() => process.exit(1), runtime.config.shutdownGraceMs + 5000).unref();
        }
        void closePostgres?.();
      },
      log: message => console.log(message),
    });
    ({ pool, externalWaitPool, guard: singleCloudGuard, authority: identityAuthority } = booted);
    if (!externalWaitPool || externalWaitPool === pool) throw new Error("Distinct PostgreSQL external wait pool is required.");
    closePostgres = installPostgresShutdown(pool, process, { externalWaitPool, getQueuePool: () => queuePool, beforeClose: async () => {
      stopping = true;
      identityAuthority?.close('SHUTDOWN');
      authDeliveryWorker?.stop?.();
      emailChangeNoticeWorker?.stop?.();
      await catalogGatewayRuntime?.close?.();
      await Promise.all([lifecycleRuntime.stop(), reconciliationRuntime.stop()]);
    } });
    boot.closePools = closePostgres;
  }
  configureRuntimeDependencies({ pool, postgresRequired: pgConfig.enabled });
  directPersistentAssignments.configure({ pool, externalWaitPool });
  const reservations = pool ? require('./pool-reservations').createPoolReservations({ max: pgConfig.max }) : null;
  const cutover = await prepareControlPlaneCutover({
    pool, env: getRuntimeEnv(), createQueuePool: () => {
      queuePool = createQueuePool(getRuntimeEnv());
      return queuePool;
    },
  });
  if (cutover.runtime) guardContext.entries.saveSlots = require("./save-slots").createSaveSlots({ flush: () => cutover.runtime.flush() });
  guardContext.entries.oauthBrowser = require("./oauth-browser-binding").createOAuthBrowserBinding({ env: getRuntimeEnv() });
  let directCapabilities = null;
  // With PostgreSQL authority, the consumers reject the JSON adapter at startup (identity-reader-guard).
  const sessions = createSessionAuthority(cutover.identitySessions || createJsonSessionPort({
    dataDir: STATE_DIR,
    getCapabilityStore: () => directCapabilities?.store || null,
  }));
  prepareCloudBoot({
    guards: guardContext,
    identity: identityAuthority ?? undefined,
    sessions,
    writeIdentityProviders: cutover.writeIdentityProviders,
    withIdentityClaim: require("./identity-claims").createIdentityClaim({
      pool: cutover.authority === "postgres" ? pool : null, flush: () => cutover.runtime.flush(),
    }),
  });
  const catalogEnv = getRuntimeEnv();
  const catalogContext = Object.freeze({ pool, externalWaitPool, config: readCatalogConfig(catalogEnv), postgres: pgConfig });
  const catalogServices = await assembleServerCatalog({
    ctx: catalogContext, env: catalogEnv, cutover,
    onGatewayConfigured: (runtime) => { catalogGatewayRuntime = runtime; },
  });
  prepareCloudCatalog(catalogServices);
  // T25: INDEX retirado del runtime. PostgreSQL es la única autoridad del catálogo; el arranque ya no fija, recupera ni publica INDEX
  // (los mensajes INDEX históricos permanecen intactos en Telegram, solo como archivo).
  accessGrants.configure({ pool, authRuntime: cutover.runtime });
  accessRuntime.configure({ pool });
  if (pool) {
    const billing = await webBillingRuntime.configure({ env: getRuntimeEnv() });
    console.log(`[billing] ${serverEnv.billingProviderEnvironment()} sale=${billing.ready ? 'ready' : 'unavailable'} code=${billing.failureCode || 'OK'}`);
    const checkout = webCheckoutRuntime.configure({
      pool, externalWaitPool,
      adapter: billing.ready ? webBillingRuntime.provider() : null,
      env: getRuntimeEnv(),
    });
    console.log(`[billing] web checkout=${checkout.ready ? 'ready' : 'unavailable'} code=${checkout.failureCode || 'OK'}`);
    const portal = webPortalRuntime.configure({
      pool,
      adapter: billing.ready ? webBillingRuntime.provider() : null,
      env: getRuntimeEnv(),
    });
    console.log(`[billing] web portal=${portal.ready ? 'ready' : 'unavailable'} code=${portal.failureCode || 'OK'}`);
    const webhook = webhookRuntime.configure({
      pool, externalWaitPool,
      adapter: billing.ready ? webBillingRuntime.provider() : null,
      env: getRuntimeEnv(),
    });
    console.log(`[billing] webhook inbox=${webhook.ready ? 'ready' : 'unavailable'} code=${webhook.failureCode || 'OK'}`);
    const lifecycle = lifecycleRuntime.configure({
      pool,
      adapter: billing.ready && webhook.ready ? webBillingRuntime.provider() : null,
      inbox: webhook.ready ? webhookRuntime.current() : null,
      onError: (area, code) => console.error(`[billing] lifecycle ${area} code=${code}`),
    });
    console.log(`[billing] lifecycle=${lifecycle.ready ? 'ready' : 'unavailable'} code=${lifecycle.failureCode || 'OK'}`);
    const reconciliation = reconciliationRuntime.configure({
      pool, externalWaitPool, authority: cutover.authority,
      adapter: billing.ready ? webBillingRuntime.provider() : null,
      onError: () => operationsRuntime.recordCondition('billing_reconciliation_exception'),
      onBacklog: () => operationsRuntime.recordCondition('queue_backlog'),
    });
    console.log(`[billing] reconciliation=${reconciliation.ready ? 'ready' : 'unavailable'} code=${reconciliation.failureCode || 'OK'}`);
    if (!billing.ready || !checkout.ready || !portal.ready || !webhook.ready || !lifecycle.ready || !reconciliation.ready) {
      operationsRuntime.recordCondition('provider_failure');
    }
  }
  if (serverEnv.isProduction() && (!pool || sessions.json)) {
    throw new Error("Production authorization requires PostgreSQL to decide the owner of each installation.");
  }
  let authBridge = null;
  const getAuthBridge = () => authBridge;
  const providerIdentityAuthority = pool
    ? createProviderIdentityAuthority({ pool, getBridge: getAuthBridge, flushAuthority: () => cutover.runtime.flush() })
    : null;

  const accountEmailNotifier = createSesEmailNotifier({ env: getRuntimeEnv() });
  let pendingSignupService = null;
  let pendingSignupActivation = null;
  const pendingSignupEnabled = serverEnv.pendingSignupEnabled();
  if (pendingSignupEnabled) {
    if (!pool || typeof cutover.runtime?.flush !== 'function') {
      throw new Error('BEATGALER_PENDING_SIGNUP_ENABLED=1 requires PostgreSQL control-plane authority.');
    }
    const keyring = await resolveSecretEnvelopeKeyring(getRuntimeEnv());
    const pendingRuntime = createPendingSignupRuntime({ pool, keyring, env: getRuntimeEnv() });
    pendingSignupService = createPendingSignupService({ pool, runtime: pendingRuntime, env: getRuntimeEnv() });
    await pendingSignupService.recoverStaleActivations();
    authDeliveryWorker = createAuthDeliveryWorker({
      service: pendingSignupService,
      emailNotifier: accountEmailNotifier,
    });
  }

  // Install these boundaries before lifecycle/containment wrappers so a public
  // register request can never fall through to the legacy create+provision path.
  installAuthPublicRegistrationHardening(guardContext, {
    env: getRuntimeEnv(),
    getAccountLifecycle: () => guardContext.entries.accountLifecycle?.runtime || null,
    getProviderIdentityAuthority: () => providerIdentityAuthority,
    sessions,
    getAuthPool: () => pool,
  });
  installPendingSignupBoundary(guardContext, {
    express,
    service: pendingSignupService,
    env: getRuntimeEnv(),
    activation: input => {
      if (!pendingSignupActivation) {
        const error = new Error('Pending signup activation is unavailable.');
        error.code = 'SIGNUP_ACTIVATION_UNAVAILABLE';
        throw error;
      }
      return pendingSignupActivation.activate(input);
    },
  });
  const accountLifecycle = installAccountLifecycle(guardContext, {
    express,
    dataDir: STATE_DIR,
    readIdentity: cutover.readIdentity,
    env: d8LifecycleEnv(getRuntimeEnv()),
    emailNotifier: accountEmailNotifier,
    pool,
    postgresAuthority: cutover.authority === 'postgres',
    getCapabilityStore: () => directCapabilities?.store || null,
    sessions,
    // X111: con autoridad postgres la lápida de cuenta borrada es durable y compartida entre procesos.
    tombstones: pool && cutover.authority === 'postgres' ? createPostgresAccountTombstones(pool) : null,
  });
  // Antes de que D8 purgue las lápidas locales y de que server-core escriba nada: las heredadas pasan a PostgreSQL
  // y el proceso carga todas las durables. Fallo cerrado: sin ellas no se sirve.
  await accountLifecycle.api.state.syncAccountTombstones();
  installLifecyclePasswordAuthority(accountLifecycle);

  if (pool) {
    const stagedEmailChange = createStagedEmailChange({
      pool,
      runtime: accountLifecycle,
      emailNotifier: accountEmailNotifier,
      notifySessionsRevoked: userId => sessions.notifyRevoked(userId),
      commitLocalEmail: async (userId, email, authoritativeUser) => {
        const bridge = getAuthBridge();
        if (!bridge?.adoptIdentityUser) {
          const error = new Error('Local auth identity bridge is unavailable.');
          error.code = 'EMAIL_CHANGE_LOCAL_COMMIT_UNAVAILABLE';
          throw error;
        }
        bridge.adoptIdentityUser({
          id: String(userId),
          username: authoritativeUser?.username,
          usernameSource: authoritativeUser?.username_source || 'beatgaler',
          email,
        });
      },
      flushAuthority: () => cutover.runtime.flush(),
      env: getRuntimeEnv(),
    });
    installStagedEmailChangeRoutes(guardContext, stagedEmailChange, { express });
    emailChangeNoticeWorker = createStagedEmailChangeNoticeWorker(stagedEmailChange, {
      onError: error => console.error('[auth] email-change notice retry failed:', error?.message || String(error)),
    });
  }

  // Sensitive legacy mutations are contained before provider reauth wraps the
  // OAuth routes, so purpose=reauth can still reach the D8 coordinator.
  installSensitiveAuthContainment(guardContext, accountLifecycle, { pool });
  applyD8RoResolutions(guardContext, accountLifecycle, { env: getRuntimeEnv(), sessions });
  // Configure the remaining entries before server-core mounts the guard table.
  installSessionSecurity(guardContext, { express, dataDir: STATE_DIR, sessions });
  installLifecycleRequestGuard(guardContext, accountLifecycle);
  installHttpContainment(guardContext, { dataDir: STATE_DIR, readIdentity: cutover.readIdentity, sessions, env: getRuntimeEnv() });
  directCapabilities = installDirectCapabilityBoundary(guardContext, { pool, env: getRuntimeEnv() });
  installSensitiveAuthCapabilityRevocation(guardContext, { store: directCapabilities?.store });
  // PostgreSQL is mandatory in production. These shared buckets therefore
  // coordinate auth abuse controls across every production process/restart;
  // the existing in-memory layer remains as an additional low-latency guard.
  installDurableAuthAbuseControls(guardContext, { pool, runtime: accountLifecycle, env: getRuntimeEnv() });
  installAuthAbuseControls(guardContext, { express, env: getRuntimeEnv() });
  installProductiveTempAuthBoundary(guardContext);
  console.log(`[control-plane] authority=${cutover.authority} installations=${sessions.json ? "json-dev" : "postgres"} vault-creation=${sessions.json ? "json-dev" : cutover.vaultCreationOpen ? "open" : "closed"} direct-capabilities=${pool ? "postgres" : "process-local-dev"} pending-signup=${pendingSignupEnabled ? 'configured' : 'disabled'}`);

  singleCloudGuard?.assertHeld();
  if (singleCloudGuard && stopping) return;
  boot.serving = true;
  // Keep this literal require: regression tooling verifies contained core boot order.
  const { listenCloudServer, __beatgalerAuthBridge } = require("./server-core");
  authBridge = __beatgalerAuthBridge;
  listenCloudServer();

  if (pendingSignupEnabled) {
    if (!authBridge) throw new Error('Pending signup activation bridge was not installed into server-core.');
    pendingSignupActivation = createSignupActivationCoordinator({
      pool,
      service: pendingSignupService,
      getBridge: getAuthBridge,
      flushAuthority: () => cutover.runtime.flush(),
      installations: sessions.installations,
      reservations,
      staleMs: serverEnv.signupActivationStaleMs(),
    });
  }

  lifecycleRuntime.start();
  reconciliationRuntime.start();
  authDeliveryWorker?.start?.();
  emailChangeNoticeWorker?.start?.();
}

const boot = { serving: false, closePools: null };
start(boot).catch(async (error) => {
  console.error("[control-plane] startup failed; cloud-server will not start:", error?.message || String(error));
  process.exitCode = 1;
  // As in `main`: until the core may answer requests, a failed start closes its pools; afterwards the usual shutdown does.
  if (!boot.serving) await boot.closePools?.().catch(() => {});
});
