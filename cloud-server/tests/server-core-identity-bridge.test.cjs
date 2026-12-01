'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
require('./helpers/no-dotenv.cjs');
const { createIdentityBridge } = require('../server-core-identity-bridge');

const MAPS = ['beatGalerUsers', 'beatGalerUsersById'];
const FUNCTIONS = [
  'normalizeBeatGalerUsername', 'normalizeEmail', 'findUserByEmail', 'generateBeatGalerHandle', 'ensurePlanState',
  'saveAuthData', 'ensureUserStorage', 'createAuthSession', 'accountPublicPayload',
];
const BRIDGE_API = [
  'userIdByUsername', 'adoptIdentityUser', 'setUsernameByUserId', 'disconnectProviderByUserId', 'adoptOrCreatePasswordUser',
  'adoptAuthoritativeUser', 'userState', 'ensureStorage', 'createSession', 'publicPayload',
];

function completeCore() {
  const core = {};
  for (const name of MAPS) core[name] = new Map();
  for (const name of FUNCTIONS) core[name] = () => {};
  core.normalizeBeatGalerUsername = value => String(value || '').trim().toLowerCase();
  return core;
}

test('con core completo devuelve las 10 funciones del puente', () => {
  const bridge = createIdentityBridge(completeCore());
  assert.deepEqual(Object.keys(bridge).sort(), [...BRIDGE_API].sort());
  for (const name of BRIDGE_API) assert.equal(typeof bridge[name], 'function', name);
  assert.equal(Object.isFrozen(bridge), true);
});

for (const name of [...MAPS, ...FUNCTIONS]) {
  test(`falla con AUTH_BRIDGE_CORE_INCOMPLETE si falta ${name}`, () => {
    const core = completeCore();
    delete core[name];
    assert.throws(() => createIdentityBridge(core), error => error.code === 'AUTH_BRIDGE_CORE_INCOMPLETE' && error.message.includes(name));
  });
}

for (const name of MAPS) {
  test(`falla si ${name} no es un Map`, () => {
    const core = completeCore();
    core[name] = {};
    assert.throws(() => createIdentityBridge(core), error => error.code === 'AUTH_BRIDGE_CORE_INCOMPLETE');
  });
}

test('sin argumentos falla con AUTH_BRIDGE_CORE_INCOMPLETE', () => {
  assert.throws(() => createIdentityBridge(), error => error.code === 'AUTH_BRIDGE_CORE_INCOMPLETE');
});

test('ensureStorage entrega al núcleo la comprobación previa a crear el grupo', async () => {
  const core = completeCore();
  const user = { id: 'u1', username: 'abc', storageChatId: '7' };
  core.beatGalerUsersById.set('u1', user);
  const calls = [];
  core.ensureUserStorage = async (...args) => { calls.push(args); };
  const options = { beforeCreate() {} };
  await createIdentityBridge(core).ensureStorage('u1', options);
  assert.deepEqual(calls, [[user, options]]);
});

test('el puente opera sobre los Map entregados (referencias vivas)', () => {
  const core = completeCore();
  const user = { id: 'u1', username: 'abc', storageChatId: '7' };
  core.beatGalerUsers.set('abc', user);
  core.beatGalerUsersById.set('u1', user);
  const bridge = createIdentityBridge(core);
  assert.equal(bridge.userIdByUsername('ABC'), 'u1');
  assert.equal(bridge.userState('u1').storageReady, true);
});
