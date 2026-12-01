'use strict';

// E4c: cada Cloud registra al arrancar si puede crear grupos, sin más datos. El server.js real se carga en un proceso por
// estado, con el puerto de identidad de PostgreSQL sobre un doble, o con JSON.
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const test = require('node:test');
const { promisify } = require('node:util');

const [mode] = process.argv.slice(2);
if (['open', 'closed', 'json'].includes(mode)) {
  const { withCloud } = require('./helpers/composition-cloud.cjs');
  const { prepareSessionCutover } = require('./helpers/composition-postgres-bridge.cjs');
  const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');
  let restore;
  withCloud(() => {}, {
    inMemory: true,
    prepare(directory) {
      if (mode !== 'json') restore = prepareSessionCutover(directory, { pool: createSessionPoolDouble(), vaultCreationOpen: mode === 'open' });
    },
  }).finally(() => restore?.()).then(() => process.exit(0), error => { console.error(error); process.exit(1); });
} else {
  for (const [state, installations, logged] of [['open', 'postgres', 'open'], ['closed', 'postgres', 'closed'], ['json', 'json-dev', 'json-dev']]) {
    test(`el arranque registra vault-creation=${logged}, sin datos sensibles`, { timeout: 60_000 }, async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [...process.execArgv, __filename, state], { timeout: 50_000 });
      // El doble solo sustituye el puerto de identidad: la autoridad configurada sigue siendo JSON.
      assert.deepEqual(stdout.split(/\r?\n/).filter(line => line.includes('vault-creation=')), [
        `[control-plane] authority=json installations=${installations} vault-creation=${logged} `
        + 'direct-capabilities=process-local-dev pending-signup=disabled',
      ]);
    });
  }
}
