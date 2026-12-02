'use strict';

const { requiredEnv } = require('./runtime-env');
const { accountsDataPath } = require('./auth-helpers');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { controlPlaneAuthorityConfig } = require('./control-plane-authority');
const { resolveSecretEnvelopeKeyring } = require('./secret-envelope-provider');
const { PostgresControlPlaneRuntime } = require('./postgres-control-plane-runtime');
const { installMultiprocessAuthSnapshotCompatibility } = require('./postgres-auth-multiprocess-compat');
const { installLegacyJsonCompatibility, installExpressDurabilityBarrier } = require('./control-plane-json-compat');
const { createPostgresProviderWriter, createPostgresSessionPort, withoutVaults } = require('./identity-store');
const { STATE_DIR, statePath } = require('./state-dir');

async function prepareControlPlaneCutover({ pool, env = requiredEnv(), secretProviderOptions, createQueuePool = () => pool } = {}) {
  const config = controlPlaneAuthorityConfig(env);
  // json solo sin PostgreSQL configurado (control-plane-authority.js): no hay pool ni marcador que comprobar.
  if (config.authority === 'json') return Object.freeze({ authority: 'json', runtime: null });

  const authPath = accountsDataPath(STATE_DIR);
  const persistentPath = statePath('cloud-data.json');
  if (!pool) throw new Error('PostgreSQL authority requires an initialized PostgreSQL pool.');

  const cryptoConfig = await resolveSecretEnvelopeKeyring(env, secretProviderOptions);
  const queuePool = createQueuePool();
  const runtime = new PostgresControlPlaneRuntime({
    pool,
    queuePool,
    expectedSnapshotSha256: config.expectedSnapshotSha256,
    cryptoConfig,
  });
  const initial = await runtime.initialize();
  // PostgreSQL decides sessions and vaults on each request. The compatibility snapshot and its delta never carry them.
  const { sessions: _sessions, ...initialAuth } = withoutVaults(initial.auth);
  // It also decides the owner of each installation. The other keys of the stored state stay as they are, read-only.
  const { linkedAccounts: _linkedAccounts, ...initialPersistent } = initial.persistent;
  const prepareProviderWrite = createPostgresProviderWriter(runtime.cryptoConfig, initialAuth);
  // Multiple cloud processes share this authority. Install per-process auth
  // deltas before virtual JSON writes can reach saveAuthSnapshot(), so one
  // process never globally deletes another process's providers/MFA.
  await installMultiprocessAuthSnapshotCompatibility(runtime, queuePool, { initialAuth });

  const { readIdentity, commitAuth } = installLegacyJsonCompatibility({
    fsModule: fs,
    runtime,
    authPath,
    persistentPath,
    initialAuth,
    initialPersistent,
    saveIdentitySnapshot: snapshot => runtime.saveAuthSnapshot(snapshot, prepareProviderWrite(snapshot)),
  });
  installExpressDurabilityBarrier(express, runtime);

  const vaultCreationOpen = env.BEATGALER_VAULT_CREATION === 'open';
  if (!vaultCreationOpen) console.warn('[storage] vault creation is closed: existing vaults and groups still work.');

  return Object.freeze({
    authority: 'postgres',
    runtime,
    readIdentity,
    identitySessions: createPostgresSessionPort({ pool, flush: () => runtime.flush(), vaultCreationOpen }),
    vaultCreationOpen,
    writeIdentityProviders: commitAuth,
    snapshotSha256: config.expectedSnapshotSha256,
    secretKeyVersion: cryptoConfig.activeKeyVersion,
  });
}

module.exports = { prepareControlPlaneCutover };
