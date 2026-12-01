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

module.exports = { preparePostgresBridgeForJsonCloud };
