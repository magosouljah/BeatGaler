'use strict';

// M7.5n-n3b (R1), defensa (a): con autoridad `postgres`, instalar http-containment o account-lifecycle sin el puerto
// `readIdentity` falla al instalar (no cae en silencio a leer el JSON de disco). E2/E3: los tres consumidores exigen el
// puerto de sesiones e instalaciones de PostgreSQL, completo, y rechazan el adaptador JSON. En modo json se conserva el comportamiento previo. Proceso propio: la autoridad se lee de process.env y account-lifecycle parchea fs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGuardContext } = require('../account-route-guards');
const { installSessionSecurity } = require('../session-security');
const { installHttpContainment } = require('../http-containment');
const { installAccountLifecycle } = require('../account-lifecycle');
const { createJsonSessionPort } = require('../identity-sessions-json');
const { INSTALLATION_OPERATIONS, SESSION_OPERATIONS, VAULT_OPERATIONS, createSessionAuthority } = require('../session-authority');
const { createMemorySessionPort } = require('./helpers/session-fixtures.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-identity-reader-guard-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const express = { application: {}, json: () => (_req, _res, next) => next() };
const READERS = [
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

const CONSUMERS = [
  ['session-security', 'sessionSecurity', (ctx, extra) => installSecurity(ctx, extra)],
  ...READERS.map(([name, entry, install]) => [name, entry, (ctx, extra) => install(ctx, { readIdentity: () => null, ...extra })]),
];
const installSecurity = (ctx, extra) => installSessionSecurity(ctx, { express, dataDir: dir, ...extra });

for (const [consumer, entry, install] of CONSUMERS) test(`${consumer}: authority=postgres sin el puerto completo de PG -> SESSION_AUTHORITY_REQUIRED y nada instalado`, () => {
  const complete = createSessionAuthority(createMemorySessionPort());
  const incomplete = [
    ...SESSION_OPERATIONS.map(name => ({ ...complete, [name]: undefined })),
    ...INSTALLATION_OPERATIONS.map(name => ({ ...complete, installations: { ...complete.installations, [name]: undefined } })),
    { ...complete, installations: undefined },
    ...VAULT_OPERATIONS.map(name => ({ ...complete, vaults: { ...complete.vaults, [name]: undefined } })),
    { ...complete, vaults: undefined },
    // La autoridad no oculta que a su puerto le falta una operación del vault.
    ...VAULT_OPERATIONS.map(name => {
      const port = createMemorySessionPort();
      return createSessionAuthority({ ...port, vaults: { ...port.vaults, [name]: undefined } });
    }),
    createSessionAuthority({ ...createMemorySessionPort(), vaults: undefined }),
  ];
  const json = createSessionAuthority(createJsonSessionPort({ dataDir: dir }));
  for (const authority of ['postgres', ' Postgres ']) {
    for (const extra of [{}, { sessions: null }, { sessions: {} }, { sessions: json }, ...incomplete.map(sessions => ({ sessions }))]) {
      const ctx = createGuardContext();
      withAuthority(authority, () => assert.throws(() => install(ctx, extra), error => {
        assert.equal(error.code, 'SESSION_AUTHORITY_REQUIRED');
        assert.ok(error.message.startsWith(`${consumer} requires the PostgreSQL session authority`));
        return true;
      }));
      assert.equal(ctx.entries[entry], undefined, `${consumer} no debe quedar instalado`);
    }
  }
});

test('session-security: con el puerto de PG instala; en modo json conserva su adaptador por defecto', () => {
  const ctx = createGuardContext();
  withAuthority('postgres', () => installSecurity(ctx, { sessions: createSessionAuthority(createMemorySessionPort()) }));
  assert.ok(ctx.entries.sessionSecurity);
  for (const authority of [undefined, 'json']) {
    const jsonCtx = createGuardContext();
    withAuthority(authority, () => installSecurity(jsonCtx, {}));
    assert.ok(jsonCtx.entries.sessionSecurity);
  }
});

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
    const sessions = createSessionAuthority(createMemorySessionPort());
    withAuthority('postgres', () => install(ctx, { readIdentity: () => null, sessions }));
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
