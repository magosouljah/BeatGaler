'use strict';

function preparePostgresBridgeForJsonCloud() {
  const accountLifecycle = require('../../account-lifecycle');
  const { installLegacyJsonCompatibility } = require('../../control-plane-json-compat');
  const original = accountLifecycle.installAccountLifecycle;
  let readBridgeIdentity;

  // withCloud mantiene authority=json para arrancar sin pool ni facturación.
  // El puente PG simulado requiere que D8 omita el scrub físico de JSON.
  accountLifecycle.installAccountLifecycle = (ctx, options) => original(ctx,
    readBridgeIdentity && options.readIdentity === readBridgeIdentity
      ? { ...options, postgresAuthority: true }
      : options);

  return {
    install(options) {
      const bridge = installLegacyJsonCompatibility(options);
      readBridgeIdentity = bridge.readIdentity;
      return bridge;
    },
    restore() {
      accountLifecycle.installAccountLifecycle = original;
    },
  };
}

// Compone el server.js real con el puerto de sesiones de PostgreSQL sobre `pool` (doble) y la cola, el veneno y el espejo
// heredados. Con `barrier`, también la barrera HTTP. Debe llamarse en `prepare` y devuelve cómo restaurarlo todo.
function prepareSessionCutover(stateDir, { pool, barrier = false, onRuntime = () => {} }) {
  const fs = require('node:fs');
  const path = require('node:path');
  const express = require('express');
  const cutover = require('../../control-plane-cutover-runtime');
  const { installExpressDurabilityBarrier } = require('../../control-plane-json-compat');
  const { createPostgresInstallationWriter } = require('../../identity-installation-writer');
  const { createPostgresSessionPort } = require('../../identity-store');
  const { installMultiprocessAuthSnapshotCompatibility } = require('../../postgres-auth-multiprocess-compat');
  const { PostgresControlPlaneRuntime } = require('../../postgres-control-plane-runtime');
  const original = cutover.prepareControlPlaneCutover;
  const bridge = preparePostgresBridgeForJsonCloud();
  let uninstall;
  let uninstallBarrier;
  cutover.prepareControlPlaneCutover = async options => {
    const config = await original(options);
    const authPath = path.join(stateDir, 'accounts-data.json');
    const { users } = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const initialAuth = { users };
    const runtime = new PostgresControlPlaneRuntime({ pool, cryptoConfig: { key: Buffer.alloc(32, 7), keyVersion: 1 } });
    await installMultiprocessAuthSnapshotCompatibility(runtime, pool, { initialAuth });
    uninstall = bridge.install({
      fsModule: fs, runtime, authPath, persistentPath: path.join(stateDir, 'cloud-data.json'),
      initialAuth, initialPersistent: {},
      saveInstallations: createPostgresInstallationWriter(runtime),
    });
    if (barrier) uninstallBarrier = installExpressDurabilityBarrier(express, runtime, { logger: { error() {} } });
    onRuntime(runtime);
    return {
      ...config, readIdentity: uninstall.readIdentity, writeIdentityProviders: uninstall.commitAuth,
      writeIdentityInstallations: uninstall.commitInstallations,
      identitySessions: createPostgresSessionPort({ pool, flush: () => runtime.flush() }),
    };
  };
  return () => {
    bridge.restore();
    cutover.prepareControlPlaneCutover = original;
    uninstallBarrier?.();
    uninstall?.();
  };
}

module.exports = { preparePostgresBridgeForJsonCloud, prepareSessionCutover };
