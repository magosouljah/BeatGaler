'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');

const previousLoader = require.extensions['.js'];
const {
  TARGET,
  bridgeSuffix,
  installServerCoreAuthBridgeLoader,
} = require('../server-core-auth-bridge-loader');

test('the installed hook compiles the source with the bridge and restores the previous loader', () => {
  const source = fs.readFileSync(TARGET, 'utf8');
  const hooked = require.extensions['.js'];
  assert.notEqual(hooked, previousLoader);
  let compiles = 0;
  hooked({
    _compile(effective, filename) {
      compiles++;
      assert.equal(filename, TARGET);
      assert.equal(effective, source + bridgeSuffix());
      assert.equal(require.extensions['.js'], previousLoader);
    },
  }, TARGET);
  assert.equal(compiles, 1);
});

test('the hook can compile the source without exposing the bridge', () => {
  const restore = installServerCoreAuthBridgeLoader({ exposeBridge: false });
  const source = fs.readFileSync(TARGET, 'utf8');
  let compiles = 0;
  try {
    require.extensions['.js']({
      _compile(effective, filename) {
        compiles++;
        assert.equal(filename, TARGET);
        assert.equal(effective, source);
      },
    }, TARGET);
    assert.equal(compiles, 1);
  } finally {
    restore();
  }
});

test('the hook rejects a missing bridge marker before compiling', () => {
  const marker = 'async function ensureUserStorage(user)';
  const source = fs.readFileSync(TARGET, 'utf8');
  assert.ok(source.includes(marker));
  const restore = installServerCoreAuthBridgeLoader();
  const readFileSync = fs.readFileSync;
  fs.readFileSync = (filename, ...args) => filename === TARGET
    ? source.replace(marker, 'async function renamedStorage(user)')
    : readFileSync(filename, ...args);
  try {
    assert.throws(() => require.extensions['.js']({
      _compile() { assert.fail('incompatible core was compiled'); },
    }, TARGET), { code: 'SERVER_CORE_AUTH_BRIDGE_INCOMPATIBLE' });
    assert.equal(require.extensions['.js'], previousLoader);
  } finally {
    fs.readFileSync = readFileSync;
    restore();
  }
});
