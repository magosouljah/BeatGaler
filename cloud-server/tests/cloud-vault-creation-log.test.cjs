'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const mode = process.argv[2];
if (mode === 'open' || mode === 'closed') {
  const { withCloud } = require('./helpers/composition-cloud.cjs');
  withCloud(() => {}, {
    inMemory: true,
    prepare() { process.env.BEATGALER_VAULT_CREATION = mode; },
  }).catch(error => { console.error(error); process.exitCode = 1; });
} else {
  for (const setting of ['open', 'closed']) {
    test(`composed Cloud logs the vault-creation setting ${setting} in its startup summary`, () => {
      const stdout = execFileSync(process.execPath, [...process.execArgv, __filename, setting], { encoding: 'utf8', timeout: 30_000 });
      assert.deepEqual(stdout.split(/\r?\n/).filter(line => line.includes('vault-creation=')), [
        `[control-plane] authority=postgres accounts=injected-test vault-creation=${setting} email-delivery=disabled direct-capabilities=injected-test`,
      ]);
    });
  }
}
