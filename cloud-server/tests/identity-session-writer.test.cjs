'use strict';

// M7.5n-n4a-r. (R1) Con autoridad `postgres`, tomar el arranque del núcleo sin el escritor de sesiones del cutover falla
// cerrado (IDENTITY_WRITER_REQUIRED); en json sin PostgreSQL se conserva el comportamiento previo. (R3) El emisor de
// sesiones no entrega el token si el COMMIT de esa sesión falla: propaga el fallo antes de que nadie construya la
// respuesta. Proceso propio: la autoridad se lee de process.env.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGuardContext } = require('../account-route-guards');
const { prepareCloudBoot, takeCloudBoot, REQUIRED_PRODUCTION_ENTRIES } = require('../cloud-boot');
const { createAuthSessionIssuer } = require('../identity-store');

function withEnv(values, fn) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  };
  try { return fn(); } finally { restore(); }
}

const quiet = fn => {
  const original = console.warn;
  console.warn = () => {};
  try { return fn(); } finally { console.warn = original; }
};

const fullGuards = () => {
  const guards = createGuardContext();
  for (const name of REQUIRED_PRODUCTION_ENTRIES) guards.entries[name] = { installed: true };
  return guards;
};

const WRITER_REQUIRED = error => error?.code === 'IDENTITY_WRITER_REQUIRED'
  && /server-core requires writeIdentitySession .*authority=postgres/.test(error.message);

test('R1: authority=postgres sin escritor de sesiones -> el núcleo no arranca (IDENTITY_WRITER_REQUIRED)', () => {
  for (const authority of ['postgres', ' Postgres ']) {
    for (const nodeEnv of [undefined, 'production']) {
      for (const writeIdentitySession of [undefined, null, {}, 'commit']) {
        withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: authority, NODE_ENV: nodeEnv }, () => {
          prepareCloudBoot({ guards: fullGuards(), writeIdentitySession });
          assert.throws(takeCloudBoot, WRITER_REQUIRED, `${authority}/${nodeEnv}/${typeof writeIdentitySession}`);
        });
      }
    }
    // Sin arranque preparado (fuera de producción) tampoco se entrega un contexto vacío con autoridad postgres.
    withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: authority, NODE_ENV: undefined }, () => {
      assert.throws(() => quiet(takeCloudBoot), WRITER_REQUIRED);
    });
  }
});

test('R1: authority=postgres con escritor -> entrega el contexto con ese escritor', () => {
  const writeIdentitySession = () => Promise.resolve();
  withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', NODE_ENV: 'production' }, () => {
    const guards = fullGuards();
    prepareCloudBoot({ guards, writeIdentitySession, writeIdentityProviders: async () => {}, writeIdentityVault: async () => {}, writeIdentityInstallations: async () => {} });
    const boot = takeCloudBoot();
    assert.equal(boot.guards, guards);
    assert.equal(boot.writeIdentitySession, writeIdentitySession);
  });
});

test('authority=postgres exige también el escritor de proveedores', () => {
  const writeIdentitySession = async () => {};
  const writeIdentityProviders = async () => {};
  withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', NODE_ENV: 'production' }, () => {
    const guards = fullGuards();
    prepareCloudBoot({ guards, writeIdentitySession });
    assert.throws(takeCloudBoot, error => error.code === 'IDENTITY_WRITER_REQUIRED'
      && /requires writeIdentityProviders .*authority=postgres/.test(error.message));
    prepareCloudBoot({ guards, writeIdentitySession, writeIdentityProviders, writeIdentityVault: async () => {}, writeIdentityInstallations: async () => {} });
    assert.equal(takeCloudBoot().writeIdentityProviders, writeIdentityProviders);
  });
});

test('authority=postgres exige también el escritor de vaults', () => {
  const writeIdentitySession = async () => {};
  const writeIdentityProviders = async () => {};
  const writeIdentityVault = async () => {};
  withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', NODE_ENV: 'production' }, () => {
    const guards = fullGuards();
    prepareCloudBoot({ guards, writeIdentitySession, writeIdentityProviders });
    assert.throws(takeCloudBoot, error => error.code === 'IDENTITY_WRITER_REQUIRED'
      && /requires writeIdentityVault .*authority=postgres/.test(error.message));
    prepareCloudBoot({ guards, writeIdentitySession, writeIdentityProviders, writeIdentityVault, writeIdentityInstallations: async () => {} });
    assert.equal(takeCloudBoot().writeIdentityVault, writeIdentityVault);
  });
});

test('authority=postgres exige también el escritor de instalaciones', () => {
  const write = async () => {};
  withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', NODE_ENV: 'production' }, () => {
    const writers = {
      guards: fullGuards(), writeIdentitySession: write, writeIdentityProviders: write, writeIdentityVault: write,
    };
    prepareCloudBoot(writers);
    assert.throws(takeCloudBoot, error => error.code === 'IDENTITY_WRITER_REQUIRED'
      && /requires writeIdentityInstallations .*authority=postgres/.test(error.message));
    prepareCloudBoot({ ...writers, writeIdentityInstallations: write });
    assert.equal(takeCloudBoot().writeIdentityInstallations, write);
  });
});

test('R1: json sin PostgreSQL sin escritor -> igual que antes (contexto preparado o vacío con aviso)', () => {
  for (const authority of [undefined, 'json']) {
    withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: authority, NODE_ENV: undefined }, () => {
      const guards = createGuardContext();
      prepareCloudBoot({ guards });
      const boot = takeCloudBoot();
      assert.equal(boot.guards, guards);
      assert.equal(boot.writeIdentitySession, undefined);
      const empty = quiet(takeCloudBoot);
      assert.equal(empty.catalog, undefined);
      assert.equal(empty.writeIdentitySession, undefined);
    });
  }
});

function issuer(writeIdentitySession) {
  const authSessions = new Map();
  const saves = [];
  const createAuthSession = createAuthSessionIssuer({
    authSessions,
    sessionKey: token => `hash:${token}`,
    saveAuthData: commit => { saves.push(commit); return commit ? commit() : undefined; },
    writeIdentitySession,
    ttlMs: 60_000,
  });
  return { createAuthSession, authSessions, saves };
}

test('R3: COMMIT de la sesión que falla -> createAuthSession rechaza y no entrega el token', async () => {
  const commitError = new Error('PostgreSQL control-plane durability failed during auth snapshot delta: COMMIT failed');
  const written = [];
  const { createAuthSession, saves } = issuer(hash => { written.push(hash); return Promise.reject(commitError); });
  let delivered;
  await assert.rejects(createAuthSession('usr_1').then(token => { delivered = token; }), error => error === commitError);
  assert.equal(delivered, undefined, 'el token no debe llegar al llamante si el COMMIT falla');
  assert.equal(saves.length, 1);
  assert.equal(written.length, 1);
});

test('R3: COMMIT correcto -> entrega el token tras el COMMIT; json sin escritor -> token síncrono', async () => {
  let release;
  const committed = new Promise(resolve => { release = resolve; });
  const written = [];
  const { createAuthSession, authSessions } = issuer(hash => { written.push(hash); return committed; });
  let delivered;
  const pending = createAuthSession('usr_1').then(token => { delivered = token; return token; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered, undefined, 'no se entrega antes del COMMIT');
  release();
  const token = await pending;
  assert.equal(written[0], `hash:${token}`);
  assert.equal(authSessions.get(`hash:${token}`).userId, 'usr_1');

  const json = issuer(undefined);
  const syncToken = json.createAuthSession('usr_2');
  assert.equal(typeof syncToken, 'string');
  assert.deepEqual(json.saves, [undefined]);
});
