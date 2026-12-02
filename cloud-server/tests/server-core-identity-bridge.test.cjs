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
  const user = { id: 'u1', username: 'abc' };
  core.beatGalerUsersById.set('u1', user);
  const calls = [];
  const vault = { telegram_chat_id: '-1001' };
  core.ensureUserStorage = async (...args) => { calls.push(args); return vault; };
  const options = { vault: null, beforeCreate() {} };
  assert.equal(await createIdentityBridge(core).ensureStorage('u1', options), vault);
  assert.deepEqual(calls, [[user, options]]);
});

test('ninguna adopción ni estado del puente lleva el vault a la memoria o a un guardado', async () => {
  const stale = { storageChatId: '-1009', storageChatTitle: 'Antiguo', storageCreatedAt: 9 };
  const identity = { id: 'u1', username: 'alpha#0001', email: 'a@example.test', passwordHash: 'hash', passwordSalt: 'salt' };
  for (const [name, existing] of [
    ['adoptIdentityUser', false], ['adoptIdentityUser', true], ['adoptOrCreatePasswordUser', false],
    ['adoptOrCreatePasswordUser', true], ['adoptAuthoritativeUser', false], ['adoptAuthoritativeUser', true],
  ]) {
    const core = completeCore();
    core.normalizeEmail = value => value;
    if (existing) {
      const user = { ...identity };
      core.beatGalerUsers.set(user.username, user);
      core.beatGalerUsersById.set(user.id, user);
    }
    const saved = [];
    core.saveAuthData = () => { saved.push(structuredClone([...core.beatGalerUsersById.values()])); };
    const bridge = createIdentityBridge(core);
    const result = await bridge[name]({ ...identity, ...stale });
    for (const value of [core.beatGalerUsersById.get('u1'), core.beatGalerUsers.get('alpha#0001'), result, bridge.userState('u1'), ...saved.flat()]) {
      assert.deepEqual(Object.keys(value).filter(key => key.startsWith('storage')), [], `${name} ${existing}`);
    }
  }
});

test('el puente opera sobre los Map entregados (referencias vivas)', () => {
  const core = completeCore();
  const user = { id: 'u1', username: 'abc' };
  core.beatGalerUsers.set('abc', user);
  core.beatGalerUsersById.set('u1', user);
  const bridge = createIdentityBridge(core);
  assert.equal(bridge.userIdByUsername('ABC'), 'u1');
  assert.equal(bridge.userState('u1').username, 'abc');
});
