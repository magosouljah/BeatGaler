'use strict';

// M7.5n-n4a-r y E2. (R1) Con autoridad `postgres`, tomar el arranque del núcleo sin el puerto de sesiones del cutover, o
// con el adaptador JSON, falla cerrado (SESSION_AUTHORITY_REQUIRED). En json sin PostgreSQL se usa el adaptador JSON.
// (R3) El emisor solo entrega el token después de confirmarlo. Cualquier fallo, incluido un COMMIT indeterminado, llega
// como SESSION_AUTHORITY_UNAVAILABLE y sin token. Proceso propio: la autoridad se lee de process.env.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGuardContext } = require('../account-route-guards');
const { prepareCloudBoot, takeCloudBoot, REQUIRED_PRODUCTION_ENTRIES } = require('../cloud-boot');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sha256String } = require('../auth-helpers');
const { createJsonSessionPort } = require('../identity-sessions-json');
const { createSessionAuthority, INSTALLATION_OPERATIONS, SESSION_OPERATIONS, SESSION_TTL_MS, VAULT_OPERATIONS } = require('../session-authority');
const { createMemorySessionPort } = require('./helpers/session-fixtures.cjs');

const pgSessions = () => createSessionAuthority(createMemorySessionPort());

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

// E5 · P10: en producción el núcleo exige además la autoridad de cuentas abierta (cloud-boot.test.cjs la prueba aparte).
const { PORT_METHODS } = require('../identity-authority');
function identityDouble() {
  const fns = names => Object.fromEntries(names.map(name => [name, () => {}]));
  return { port: { ...fns(PORT_METHODS.sessions), accounts: fns(PORT_METHODS.accounts),
    installations: fns(PORT_METHODS.installations), vaults: fns(PORT_METHODS.vaults) }, isOpen: () => true };
}

const PORT_REQUIRED = error => error?.code === 'SESSION_AUTHORITY_REQUIRED'
  && /server-core requires the PostgreSQL session authority .*authority=postgres/.test(error.message);

test('R1: authority=postgres sin puerto de sesiones de PG -> el núcleo no arranca (SESSION_AUTHORITY_REQUIRED)', () => {
  const json = createSessionAuthority(createJsonSessionPort({ dataDir: os.tmpdir() }));
  const incomplete = SESSION_OPERATIONS.map(name => ({ ...pgSessions(), [name]: undefined }));
  for (const authority of ['postgres', ' Postgres ']) {
    for (const nodeEnv of [undefined, 'production']) {
      for (const sessions of [undefined, null, {}, 'commit', json, ...incomplete]) {
        withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: authority, NODE_ENV: nodeEnv }, () => {
          prepareCloudBoot({ guards: fullGuards(), sessions });
          assert.throws(takeCloudBoot, PORT_REQUIRED, `${authority}/${nodeEnv}/${typeof sessions}`);
        });
      }
    }
    // Sin arranque preparado (fuera de producción) tampoco se entrega un contexto vacío con autoridad postgres.
    withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: authority, NODE_ENV: undefined }, () => {
      assert.throws(() => quiet(takeCloudBoot), PORT_REQUIRED);
    });
  }
});

test('R1: authority=postgres con el puerto -> entrega el contexto con ese puerto', () => {
  const sessions = pgSessions();
  withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', NODE_ENV: 'production' }, () => {
    const guards = fullGuards();
    prepareCloudBoot({ guards, sessions, writeIdentityProviders: async () => {}, identity: identityDouble() });
    const boot = takeCloudBoot();
    assert.equal(boot.guards, guards);
    assert.equal(boot.sessions, sessions);
  });
});

test('authority=postgres exige también el escritor de proveedores', () => {
  const sessions = pgSessions();
  const writeIdentityProviders = async () => {};
  withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', NODE_ENV: 'production' }, () => {
    const guards = fullGuards();
    prepareCloudBoot({ guards, sessions });
    assert.throws(takeCloudBoot, error => error.code === 'IDENTITY_WRITER_REQUIRED'
      && /requires writeIdentityProviders .*authority=postgres/.test(error.message));
    prepareCloudBoot({ guards, sessions, writeIdentityProviders, identity: identityDouble() });
    assert.equal(takeCloudBoot().writeIdentityProviders, writeIdentityProviders);
  });
});

test('authority=postgres exige también las operaciones del vault del puerto, que sustituyen al escritor', () => {
  withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', NODE_ENV: 'production' }, () => {
    const boot = { guards: fullGuards(), writeIdentityProviders: async () => {}, identity: identityDouble() };
    const complete = pgSessions();
    for (const vaults of [undefined, {}, ...VAULT_OPERATIONS.map(name => ({ ...complete.vaults, [name]: undefined }))]) {
      prepareCloudBoot({ ...boot, sessions: { ...complete, vaults } });
      assert.throws(takeCloudBoot, PORT_REQUIRED);
    }
    prepareCloudBoot({ ...boot, sessions: complete });
    assert.deepEqual(Object.keys(takeCloudBoot().sessions.vaults).sort(), [...VAULT_OPERATIONS].sort());
  });
});

test('authority=postgres exige también las operaciones de instalación del puerto, que sustituyen al escritor', () => {
  const write = async () => {};
  withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', NODE_ENV: 'production' }, () => {
    const boot = { guards: fullGuards(), writeIdentityProviders: write, identity: identityDouble() };
    const complete = pgSessions();
    for (const name of INSTALLATION_OPERATIONS) {
      prepareCloudBoot({ ...boot, sessions: { ...complete, installations: { ...complete.installations, [name]: undefined } } });
      assert.throws(takeCloudBoot, PORT_REQUIRED, name);
    }
    prepareCloudBoot({ ...boot, sessions: complete });
    assert.equal(takeCloudBoot().sessions, complete);
  });
});

test('R1: json sin PostgreSQL sin puerto -> adaptador JSON (contexto preparado o vacío con aviso)', () => {
  for (const authority of [undefined, 'json']) {
    withEnv({ BEATGALER_CONTROL_PLANE_AUTHORITY: authority, NODE_ENV: undefined }, () => {
      const guards = createGuardContext();
      prepareCloudBoot({ guards });
      const boot = takeCloudBoot();
      assert.equal(boot.guards, guards);
      assert.ok(boot.sessions.json);
      const empty = quiet(takeCloudBoot);
      assert.equal(empty.catalog, undefined);
      assert.ok(empty.sessions.json);
    });
  }
});

test('R3: un fallo al emitir -> sin token. Solo SESSION_INVALID conserva su código', async () => {
  for (const [code, expected] of [
    ['IDENTITY_COMMIT_INDETERMINATE', 'SESSION_AUTHORITY_UNAVAILABLE'], ['IDENTITY_TX_TIMEOUT', 'SESSION_AUTHORITY_UNAVAILABLE'],
    ['ECONNREFUSED', 'SESSION_AUTHORITY_UNAVAILABLE'], ['SESSION_INVALID', 'SESSION_INVALID'],
  ]) {
    const port = createMemorySessionPort();
    port.before.issue = async () => { throw Object.assign(new Error('detalle interno'), { code }); };
    let delivered;
    await assert.rejects(createSessionAuthority(port).issue({ userId: 'usr_1' }).then(token => { delivered = token; }),
      { code: expected, message: expected });
    assert.equal(delivered, undefined);
  }
});

test('un error de la autoridad nunca equivale a «sin sesión»; las listas locales solo rechazan', async () => {
  const port = createMemorySessionPort();
  const sessions = createSessionAuthority(port);
  const hash = sha256String(await sessions.issue({ userId: 'usr_1' }));
  for (const [operation, input] of [['resolve', hash], ['list', 'usr_1'], ['revoke', { userId: 'usr_1', sessionHash: hash }], ['revokeAll', { userId: 'usr_1' }]]) {
    port.before[operation] = async () => { throw new Error('pg down'); };
    await assert.rejects(sessions[operation](input), { code: 'SESSION_AUTHORITY_UNAVAILABLE' }, operation);
    delete port.before[operation];
  }
  assert.equal((await sessions.resolve(hash)).user_id, 'usr_1', 'los fallos no cambian la sesión');

  // Las listas se leen después de la respuesta: una revocación local simultánea también rechaza.
  const revoked = new Set();
  sessions.rejectWhen(value => revoked.has(value));
  sessions.rejectWhen((_value, userId) => userId === 'usr_deleted');
  port.before.resolve = async () => { revoked.add(hash); };
  assert.equal(await sessions.resolve(hash), null);
  const deleted = sha256String(await sessions.issue({ userId: 'usr_deleted' }));
  assert.equal(await sessions.resolve(deleted), null);
  // Lo que no está en la autoridad no pasa aunque ninguna lista lo rechace.
  assert.equal(await sessions.resolve(sha256String('unknown')), null);
});

test('una revocación avisa a los streams del usuario, incluso si su COMMIT es indeterminado', async () => {
  const port = createMemorySessionPort();
  const sessions = createSessionAuthority(port);
  const notified = [];
  const unwatch = sessions.watchRevocations(userId => notified.push(userId));
  await sessions.revoke({ userId: 'usr_1', sessionHash: 'x' });
  port.before.revokeAll = async () => { throw Object.assign(new Error(), { code: 'IDENTITY_COMMIT_INDETERMINATE' }); };
  await assert.rejects(sessions.revokeAll({ userId: 'usr_2' }));
  sessions.notifyRevoked('usr_3');
  unwatch();
  sessions.notifyRevoked('usr_4');
  assert.deepEqual(notified, ['usr_1', 'usr_2', 'usr_3']);
});

test('adaptador JSON: conserva el formato del archivo, revoca capacidades y guarda antes de entregar', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-json-sessions-'));
  const file = path.join(dataDir, 'accounts-data.json');
  const users = [{ id: 'usr_1', username: 'one#0001', usernameSource: 'beatgaler', email: 'one@example.test' }];
  const now = 1_800_000_000_000;
  const revoked = [];
  let store = { async revokeAuthSession(input) { revoked.push(input); } };
  try {
    const port = createJsonSessionPort({ dataDir, now: () => now, getCapabilityStore: () => store });
    const old = { userId: 'usr_1', createdAt: 1, expiresAt: now + 5 };
    port.json.load({ old, expired: { ...old, expiresAt: now } });
    let saves = 0;
    const save = () => {
      saves += 1;
      fs.writeFileSync(file, JSON.stringify({ users, sessions: port.json.records() }, null, 2));
    };
    port.json.onChange(save);
    save();

    const token = await port.issue({ userId: 'usr_1' });
    const hash = sha256String(token);
    assert.equal(saves, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({
      users, sessions: { old, [hash]: { userId: 'usr_1', createdAt: now, expiresAt: now + SESSION_TTL_MS } },
    }, null, 2));
    const row = await port.resolve(hash);
    assert.deepEqual([row.user_id, row.username, row.username_source, row.email, row.expires_at.getTime()],
      ['usr_1', 'one#0001', 'beatgaler', 'one@example.test', now + SESSION_TTL_MS]);
    assert.deepEqual((await port.list('usr_1')).map(item => item.session_key_hash), [hash, 'old']);
    await assert.rejects(port.issue({ userId: 'usr_1', isPasswordOverrideCurrent: () => false }), { code: 'SESSION_INVALID' });
    assert.equal(saves, 2, 'una clave sustituida no guarda ninguna sesión');

    // Una sesión ajena no se revoca. Si falla el almacén de capacidades, la propia se conserva.
    assert.equal(await port.revoke({ userId: 'usr_2', sessionHash: hash }), 0);
    store = null;
    await assert.rejects(port.revoke({ userId: 'usr_1', sessionHash: hash }), { code: 'DIRECT_CAPABILITY_REVOKE_FAILED' });
    assert.ok(await port.resolve(hash));
    store = { async revokeAuthSession(input) { revoked.push(input); } };
    assert.equal(await port.revoke({ userId: 'usr_1', sessionHash: hash }), 1);
    assert.equal(await port.resolve(hash), null);
    assert.equal(await port.revokeAll({ userId: 'usr_1', exceptHash: 'old' }), 0);
    assert.equal(await port.revokeAll({ userId: 'usr_1' }), 1);
    assert.deepEqual(revoked, [
      { authSessionHash: hash, reason: 'session_revoke_one' }, { authSessionHash: 'old', reason: 'session_revoke_all' },
    ]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).sessions, {});
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
