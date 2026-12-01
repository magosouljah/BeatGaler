'use strict';

const assert = require('node:assert/strict');
const { createMasterDouble } = require('./master-double.cjs');

Object.assign(process.env, {
  BEATGALER_PENDING_SIGNUP_ENABLED: '1',
  BEATGALER_SIGNUP_PEPPER: 'identity-golden-fixture-pepper-32-bytes',
  BEATGALER_PUBLIC_REGISTRATION: '1',
  BEATGALER_OAUTH_PUBLIC_BASE: 'http://127.0.0.1',
  GOOGLE_CLIENT_ID: 'fixture-google-client',
  GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
  X_CLIENT_ID: 'fixture-x-client',
});

const storage = require('../../master-storage');
const chatArg = process.argv.find(arg => arg.startsWith('--chat-base='));
let chatNumber = chatArg ? Number(chatArg.slice(12)) : 1000000120;
storage.createPrivateUserStorageGroup = createMasterDouble({
  send: async accountId => ({ botApiChatId: Number(`-1001${++chatNumber}`), title: `Vault [BG:${accountId}]` }),
});
storage.masterStorageReady = () => true;

const xProfiles = {
  first: { id: 'golden-x-first', username: 'goldenhandle', name: 'X First' },
  second: { id: 'golden-x-second', username: 'goldenhandle', name: 'X Second' },
};
let xMeCalls = 0;
const guardedFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  const endpoint = url.origin + url.pathname;
  if (endpoint === 'https://api.x.com/2/oauth2/token' || endpoint === 'https://oauth2.googleapis.com/token') {
    const code = new URLSearchParams(init.body).get('code');
    assert.ok(Object.hasOwn(xProfiles, code) || code === 'google');
    return Response.json({ access_token: `fake-access-${code}`, refresh_token: `fake-refresh-${code}`, expires_in: 7200 });
  }
  if (endpoint === 'https://api.x.com/2/users/me') {
    xMeCalls += 1;
    const code = String(init.headers.Authorization).replace('Bearer fake-access-', '');
    assert.ok(Object.hasOwn(xProfiles, code));
    return Response.json({ data: xProfiles[code] });
  }
  if (endpoint === 'https://openidconnect.googleapis.com/v1/userinfo') {
    assert.equal(init.headers.Authorization, 'Bearer fake-access-google');
    return Response.json({ sub: 'golden-google', email: 'google-golden@example.test', email_verified: true, name: 'Google Golden' });
  }
  return guardedFetch(input, init);
};

// Dobles controlados por IPC: reloj del proceso y perfil X que devuelve el
// proveedor falso. Permiten alcanzar syncXIdentity (>5 min) y la expiración.
let clockOffset = 0;
const realNow = Date.now;
Date.now = () => realNow() + clockOffset;
process.on('message', message => {
  if (Number.isFinite(message?.advanceMs)) clockOffset += message.advanceMs;
  if (message?.xProfile) xProfiles[message.xProfile.code] = message.xProfile.profile;
  process.send({ ack: true, clockOffset, xMeCalls });
});

if (process.argv.includes('--core-login')) {
  // En el Cloud completo la guarda exterior enmascara R2. Aislar únicamente
  // esa guarda permite comprobar el handler real con las demás capas y PG.
  const guards = require('../../account-route-guards');
  const mount = guards.mountAccountRouteGuards;
  guards.mountAccountRouteGuards = (app, table, ctx) => {
    const entry = ctx.entries.authPublicRegistrationHardening;
    const post = entry.post;
    entry.post = function (route, handlers) {
      return post.call({ ...this, next: (path, ...stack) => this.next(path,
        ...stack.filter(handler => path !== '/auth/login' || handler.name !== 'emailOnlyLogin')) }, route, handlers);
    };
    return mount(app, table, ctx);
  };
}

require('./accounts-postgres.worker.cjs');
