'use strict';

// M7.5n-n3b (R1), defensa (a): con autoridad `postgres`, instalar session-security, http-containment o account-lifecycle
// sin el puerto `readIdentity` falla al instalar (no cae en silencio a leer el JSON de disco). En modo json el
// comportamiento previo se conserva. Proceso propio: la autoridad se lee de process.env y account-lifecycle parchea fs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGuardContext } = require('../account-route-guards');
const { installSessionSecurity } = require('../session-security');
const { installHttpContainment } = require('../http-containment');
const { installAccountLifecycle } = require('../account-lifecycle');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-identity-reader-guard-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const express = { application: {}, json: () => (_req, _res, next) => next() };
const READERS = [
  ['session-security', 'sessionSecurity', (ctx, extra) => installSessionSecurity(ctx, { express, dataDir: dir, ...extra })],
  ['http-containment', 'httpContainment', (ctx, extra) => installHttpContainment(ctx, { dataDir: dir, env: {}, ...extra })],
  ['account-lifecycle', 'accountLifecycle', (ctx, extra) => installAccountLifecycle(ctx, { express, dataDir: dir, env: {}, ...extra })],
];

function withAuthority(value, fn) {
  const previous = process.env.BEATGALER_CONTROL_PLANE_AUTHORITY;
  if (value === undefined) delete process.env.BEATGALER_CONTROL_PLANE_AUTHORITY;
  else process.env.BEATGALER_CONTROL_PLANE_AUTHORITY = value;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.BEATGALER_CONTROL_PLANE_AUTHORITY;
    else process.env.BEATGALER_CONTROL_PLANE_AUTHORITY = previous;
  }
}

for (const [name, entry, install] of READERS) {
  test(`${name}: authority=postgres sin readIdentity -> IDENTITY_READER_REQUIRED y nada instalado`, () => {
    for (const authority of ['postgres', ' Postgres ']) {
      for (const extra of [{}, { readIdentity: undefined }, { readIdentity: null }, { readIdentity: {} }]) {
        const ctx = createGuardContext();
        withAuthority(authority, () => assert.throws(() => install(ctx, extra), error => {
          assert.equal(error.code, 'IDENTITY_READER_REQUIRED');
          assert.match(error.message, new RegExp(`^${name} requires readIdentity`));
          return true;
        }));
        assert.equal(ctx.entries[entry], undefined, `${name} no debe quedar instalado`);
      }
    }
  });

  test(`${name}: authority=postgres con readIdentity -> instala y usa el puerto`, () => {
    const ctx = createGuardContext();
    withAuthority('postgres', () => install(ctx, { readIdentity: () => null }));
    assert.ok(ctx.entries[entry], `${name} instalado`);
  });

  test(`${name}: modo json (sin autoridad o json) sin readIdentity -> se conserva el comportamiento previo`, () => {
    for (const authority of [undefined, 'json']) {
      const ctx = createGuardContext();
      withAuthority(authority, () => install(ctx, {}));
      assert.ok(ctx.entries[entry], `${name} instalado en modo json`);
    }
  });
}
