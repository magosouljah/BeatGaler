'use strict';

// Modo JSON (desarrollo y pruebas, hasta E6): la misma interfaz que el puerto de PostgreSQL y los mismos bytes en disco.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { accountsDataPath, sha256String } = require('../auth-helpers');
const { createHttpContainment } = require('../http-containment');
const { createJsonSessionPort } = require('../identity-sessions-json');
const { INSTALLATION_OPERATIONS, SESSION_TTL_MS, createSessionAuthority } = require('../session-authority');

const START = 1_800_000_000_000;
const CONFLICT = { code: 'INSTALLATION_CONFLICT' };
const BUSY = { code: 'INSTALLATION_CLAIM_BUSY' };
const INVALID = { code: 'SESSION_INVALID' };

const users = [
  { id: 'usr_a', username: 'alpha#0001', storageChatId: '-1001234567890', storageChatTitle: 'Vault A', storageCreatedAt: 7 },
  { id: 'usr_b', username: 'beta#0002', storageChatId: '-1009876543210', storageChatTitle: null, storageCreatedAt: null },
];

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-installations-json-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: START };
  const capabilities = { async revokeAuthSession() {} };
  const port = createJsonSessionPort({
    dataDir: dir, now: () => clock.now, getCapabilityStore: () => capabilities,
  });
  const accountsFile = accountsDataPath(dir);
  // server-core guarda juntos usuarios y sesiones.
  const saveAccounts = (list = users) => fs.writeFileSync(accountsFile, JSON.stringify({ users: list, sessions: port.json.records() }));
  saveAccounts();
  port.json.onChange(saveAccounts);
  const sessions = createSessionAuthority(port);
  const raw = name => fs.readFileSync(path.join(dir, name), 'utf8');
  return { dir, clock, capabilities, sessions, port, saveAccounts, state: () => raw('cloud-data.json'), bindings: () => raw('authz-session-bindings.json') };
}

// Forma, orden y formato que escribía server-core.
function link(user, connectedAt) {
  const chat = Number(user.storageChatId);
  return {
    beatgalerAccountId: user.id, beatgalerUsername: user.username, telegramUserId: chat, telegramUsername: user.username,
    connectedAt, storageChatId: chat, storageChatTitle: user.storageChatTitle || user.username,
    storageLinkedAt: user.storageCreatedAt || connectedAt,
  };
}
const bytes = (linkedAccounts, rest = {}) => JSON.stringify({
  linkedAccounts, uploadedFiles: {}, beatTopics: {}, pendingTopicDeletes: {}, messageRedirects: {}, ...rest,
}, null, 2);

test('vincular, reanudar, salir y desconectar escriben los mismos bytes y conservan las demás claves', async t => {
  const { dir, clock, sessions, state, bindings } = fixture(t);
  const rest = {
    uploadedFiles: { f: { beatgalerUserId: 'x' } }, beatTopics: { 'x:1': { messageThreadId: 1 } },
    pendingTopicDeletes: { 'x:2': { beatId: '2' } }, messageRedirects: { 'x:3': 4 },
  };
  const old = { beatgalerAccountId: 'deleted-account', legacyField: true };
  fs.writeFileSync(path.join(dir, 'cloud-data.json'), JSON.stringify({ ...rest, linkedAccounts: { old }, unknown: 1 }));
  const guard = { 'oauth:state': { flowId: 'flow' } };
  fs.writeFileSync(path.join(dir, 'authz-session-bindings.json'), JSON.stringify(guard));

  const token = await sessions.issue({ userId: 'usr_a', installation: { installationId: 'one' } });
  const hash = sha256String(token);
  assert.equal(state(), bytes({ old, one: link(users[0], START) }, rest));
  const association = { installationId: 'one', tenantId: 'usr_a', boundAt: START, expiresAt: START + SESSION_TTL_MS };
  assert.equal(bindings(), JSON.stringify({ ...guard, [hash]: association }, null, 2));
  let session = await sessions.resolve(hash);
  assert.deepEqual([session.installation_id, session.installation_linked_at.getTime()], ['one', START]);

  clock.now += 5000;
  await sessions.installations.link({ userId: 'usr_a', sessionHash: hash, installation: { installationId: 'one' } });
  const tokenB = await sessions.issue({ userId: 'usr_b', installation: { installationId: 'two' } });
  assert.equal(state(), bytes({ old, one: link(users[0], START + 5000), two: link(users[1], START + 5000) }, rest));
  assert.equal(bindings(), JSON.stringify({
    ...guard, [hash]: { ...association, boundAt: START + 5000 },
    [sha256String(tokenB)]: { installationId: 'two', tenantId: 'usr_b', boundAt: START + 5000, expiresAt: START + 5000 + SESSION_TTL_MS },
  }, null, 2));

  // Desconectar conserva la asociación de la sesión. Salir solo quita lo propio y deja intacto el archivo de guardas.
  assert.equal(await sessions.installations.unlink({ userId: 'usr_a', sessionHash: hash, installationId: 'one' }), true);
  assert.equal(await sessions.installations.unlink({ userId: 'usr_a', sessionHash: hash, installationId: 'one' }), false);
  await assert.rejects(sessions.installations.unlink({ userId: 'usr_a', sessionHash: hash, installationId: 'two' }),
    { code: 'INSTALLATION_NOT_AUTHORIZED' });
  session = await sessions.resolve(hash);
  assert.deepEqual([session.installation_id, session.installation_linked_at], ['one', null]);
  const before = bindings();
  assert.equal(await sessions.revoke({ userId: 'usr_a', sessionHash: hash, installationId: 'two' }), 1);
  assert.equal(state(), bytes({ old, two: link(users[1], START + 5000) }, rest));
  assert.equal(await sessions.revoke({ userId: 'usr_b', sessionHash: sha256String(tokenB), installationId: 'two' }), 1);
  assert.equal(await sessions.revoke({ userId: 'usr_b', sessionHash: sha256String(tokenB), installationId: 'old' }), 0);
  assert.equal(state(), bytes({ old }, rest));
  assert.equal(bindings(), before);
});

test('asignar un vault JSON actualiza solo las copias de esa cuenta y conserva sus bytes', async t => {
  const { sessions, port, saveAccounts, state } = fixture(t);
  const adopted = { userId: 'usr_a', chatId: '-1005', title: 'New', createdAt: START };
  const unassigned = { ...users[0], username: 'renamed', storageChatId: null };
  port.json.onAssignVault(({ chatId, title, createdAt }) => {
    const assigned = { ...unassigned, storageChatId: chatId, storageChatTitle: title, storageCreatedAt: createdAt };
    saveAccounts([assigned, users[1]]);
    return assigned;
  });
  saveAccounts([unassigned, users[1]]);
  assert.equal((await sessions.vaults.assign(adopted)).status, 'assigned');
  assert.throws(state, { code: 'ENOENT' }, 'sin vínculos no escribe');
  saveAccounts();
  await sessions.issue({ userId: 'usr_a', installation: { installationId: 'one' } });
  await sessions.issue({ userId: 'usr_b', installation: { installationId: 'two' } });
  const [a, b] = users.map(user => link(user, START));
  saveAccounts([unassigned, users[1]]);
  assert.equal((await sessions.vaults.assign(adopted)).status, 'assigned');
  assert.equal(state(), bytes({
    one: { ...a, beatgalerUsername: 'renamed', telegramUserId: -1005, storageChatId: -1005, storageChatTitle: 'New' }, two: b,
  }));
  assert.equal(port.json.clearInstallationStorage, undefined, 'clearInstallationStorage se retiró');
  assert.equal(port.json.rebindInstallationStorage, undefined, 'rebindInstallationStorage se retiró');
});

test('un solo dueño: el conflicto no deja sesión ni cambia el vínculo; una cuenta borrada no es dueña', async t => {
  const { sessions, port, saveAccounts, state } = fixture(t);
  const { installations } = sessions;
  const token = await sessions.issue({ userId: 'usr_a', installation: { installationId: 'one' } });
  const hash = sha256String(token);
  const saved = state();
  await assert.rejects(sessions.issue({ userId: 'usr_b', installation: { installationId: 'one' } }), CONFLICT);
  assert.deepEqual(Object.keys(port.json.records()), [hash]);
  const other = sha256String(await sessions.issue({ userId: 'usr_b' }));
  await assert.rejects(installations.link({ userId: 'usr_b', sessionHash: other, installation: { installationId: 'one' } }), CONFLICT);
  for (const input of [{ userId: 'usr_a', sessionHash: 'revoked' }, { userId: 'usr_b', sessionHash: hash }]) {
    await assert.rejects(installations.link({ ...input, installation: { installationId: 'free' } }), INVALID);
    await assert.rejects(installations.unlink({ ...input, installationId: 'one' }), INVALID);
  }
  assert.equal(state(), saved);
  assert.equal(await installations.owner('one'), 'usr_a');
  assert.deepEqual(await installations.list('usr_a'), ['one']);
  assert.deepEqual(await installations.list('usr_b'), []);

  saveAccounts(users.slice(1));
  assert.equal(await installations.owner('one'), null);
  await installations.link({ userId: 'usr_b', sessionHash: other, installation: { installationId: 'one' } });
  assert.equal(await installations.owner('one'), 'usr_b');
});

test('las reservas tienen token y plazo, y todas las operaciones del puerto existen', async t => {
  const { clock, sessions, port, state } = fixture(t);
  assert.deepEqual(Object.keys(port.installations).sort(), [...INSTALLATION_OPERATIONS].sort());
  const { installations } = sessions;
  const mine = { installationId: 'one', token: 'signup:1', ttlMs: 1000 };
  const rival = { installationId: 'one', token: 'oauth:2', ttlMs: 1000 };
  const session = sha256String(await sessions.issue({ userId: 'usr_b' }));
  assert.equal(await installations.reserve(mine), 'reserved');
  assert.equal(await installations.reserve(mine), 'reserved', 'el mismo token es reentrante');
  assert.equal(await installations.reserve(rival), 'busy');
  await assert.rejects(installations.renew(rival), BUSY);
  assert.equal(await installations.release(rival), false);
  await assert.rejects(installations.link({ userId: 'usr_b', sessionHash: session, installation: { installationId: 'one' } }), BUSY);
  for (const token of [undefined, null, '', rival.token]) {
    await assert.rejects(installations.linkNewAccount({ userId: 'usr_a', installation: { installationId: 'one', token } }), BUSY);
  }
  clock.now += 900;
  await installations.renew(mine);
  clock.now += 900;
  assert.equal(await installations.reserve(rival), 'busy', 'la renovación alarga el plazo');
  clock.now += 100;
  await assert.rejects(installations.renew(mine), BUSY);
  assert.equal(await installations.reserve(rival), 'reserved');
  assert.equal(await installations.release(mine), false, 'un token antiguo no libera la reserva nueva');
  await assert.rejects(installations.linkNewAccount({ userId: 'usr_a', installation: mine }), BUSY);
  assert.throws(state, { code: 'ENOENT' });

  await installations.linkNewAccount({ userId: 'usr_b', installation: rival });
  assert.equal(await installations.reserve({ ...mine, userId: 'usr_b' }), 'owned');
  assert.equal(await installations.reserve({ ...mine, userId: null }), 'conflict');
  await installations.renew({ ...mine, userId: 'usr_b' });
  await assert.rejects(installations.renew({ ...mine, userId: 'usr_a' }), BUSY);
  assert.equal(await installations.release(rival), false, 'el vínculo consume la reserva');
});

test('un ID como __proto__ o constructor se guarda y se lee como cualquier otro', async t => {
  const { dir, sessions, state, bindings } = fixture(t);
  const old = '{"linkedAccounts":{"__proto__":{"beatgalerAccountId":"usr_b","old":1}},"beatTopics":{"__proto__":{"messageThreadId":1}}}';
  fs.writeFileSync(path.join(dir, 'cloud-data.json'), old);
  fs.writeFileSync(path.join(dir, 'authz-session-bindings.json'), '{"__proto__":{"kept":1}}');
  const { installations } = sessions;
  assert.equal(await installations.owner('__proto__'), 'usr_b');
  for (const id of ['constructor', 'toString']) assert.equal(await installations.owner(id), null);
  await assert.rejects(sessions.issue({ userId: 'usr_a', installation: { installationId: '__proto__' } }), CONFLICT);
  const b = sha256String(await sessions.issue({ userId: 'usr_b', installation: { installationId: '__proto__' } }));
  const a = sha256String(await sessions.issue({ userId: 'usr_a', installation: { installationId: 'constructor' } }));
  const text = value => JSON.stringify(value, null, 2).replaceAll('\n', '\n    ');
  assert.equal(state(), `{
  "linkedAccounts": {
    "__proto__": ${text(link(users[1], START))},
    "constructor": ${text(link(users[0], START))}
  },
  "uploadedFiles": {},
  "beatTopics": {
    "__proto__": {
      "messageThreadId": 1
    }
  },
  "pendingTopicDeletes": {},
  "messageRedirects": {}
}`);
  assert.equal(Object.hasOwn(JSON.parse(bindings()), '__proto__'), true);
  assert.deepEqual(Object.keys(JSON.parse(bindings())).sort(), ['__proto__', a, b].sort());
  for (const [hash, id] of [[b, '__proto__'], [a, 'constructor']]) {
    const { installation_id: own, installation_linked_at: linkedAt } = await sessions.resolve(hash);
    assert.deepEqual([own, linkedAt instanceof Date], [id, true]);
  }
  assert.deepEqual([await installations.list('usr_a'), await installations.list('usr_b')], [['constructor'], ['__proto__']]);
  assert.equal(await installations.unlink({ userId: 'usr_b', sessionHash: b, installationId: '__proto__' }), true);
  assert.equal(await installations.owner('__proto__'), null);
});

test('logout y disconnect no usan una instalación que la sesión ya dejó', async t => {
  const { sessions } = fixture(t);
  const { installations } = sessions;
  for (const command of ['unlink', 'revoke']) {
    const sessionHash = sha256String(await sessions.issue({ userId: 'usr_a', installation: { installationId: 'before' } }));
    await installations.link({ userId: 'usr_a', sessionHash, installation: { installationId: 'after' } });
    const input = { userId: 'usr_a', sessionHash, installationId: 'before' };
    if (command === 'unlink') await assert.rejects(installations.unlink(input), { code: 'INSTALLATION_NOT_AUTHORIZED' });
    else assert.equal(await sessions.revoke(input), 1);
    assert.deepEqual(await installations.list('usr_a'), ['before', 'after']);
    assert.equal(Boolean(await sessions.resolve(sessionHash)), command === 'unlink');
  }
  // Una sesión sin instalación (tras un alta) sí usa la que pide.
  const unbound = sha256String(await sessions.issue({ userId: 'usr_a' }));
  await sessions.revoke({ userId: 'usr_a', sessionHash: unbound, installationId: 'before' });
  assert.deepEqual(await installations.list('usr_a'), ['after']);
});

test('dos logouts de la misma sesión con un login entre ambos: solo desvincula el que la borró', async t => {
  const { capabilities, sessions } = fixture(t);
  const installation = { installationId: 'one' };
  const old = sha256String(await sessions.issue({ userId: 'usr_a', installation }));
  const waiting = [];
  capabilities.revokeAuthSession = () => new Promise(resolve => waiting.push(resolve));
  const logout = () => sessions.revoke({ userId: 'usr_a', sessionHash: old, installationId: 'one' });
  // Los dos leen la sesión antes de que ninguno la borre.
  const slow = logout();
  const fast = logout();
  assert.equal(waiting.length, 2);
  waiting[1]();
  assert.equal(await fast, 1);
  assert.equal(await sessions.installations.owner('one'), null);
  const entered = sha256String(await sessions.issue({ userId: 'usr_a', installation }));
  waiting[0]();
  assert.equal(await slow, 0, 'no borró ninguna sesión');
  assert.equal(await sessions.installations.owner('one'), 'usr_a');
  assert.ok((await sessions.resolve(entered)).installation_linked_at, 'el login nuevo sigue autorizado');

  // Cerrar todas a la vez también cuenta solo las que borra cada llamada.
  waiting.length = 0;
  const all = [1, 2].map(() => sessions.revokeAll({ userId: 'usr_a' }));
  for (const resolve of waiting) resolve();
  assert.deepEqual((await Promise.all(all)).sort(), [0, 1]);
});

test('una asociación vencida con la sesión viva da el 401 anterior, sin autorizar', async t => {
  const { dir, clock, sessions } = fixture(t);
  const sessionHash = sha256String(await sessions.issue({ userId: 'usr_a', installation: { installationId: 'one' } }));
  const file = path.join(dir, 'authz-session-bindings.json');
  const containment = createHttpContainment({ dataDir: dir, env: {}, now: () => clock.now, sessions });
  const authorize = async expiresAt => {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved[sessionHash].expiresAt = expiresAt;
    fs.writeFileSync(file, JSON.stringify(saved));
    const record = await sessions.resolve(sessionHash);
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    const req = { body: {}, headers: {}, beatgalerSessionSecurity: { ok: true, userId: 'usr_a', innerHash: sessionHash, record } };
    let passed = false;
    containment.installationOwner(req, res, () => { passed = true; });
    return [passed, res.code, res.body?.error];
  };
  // Sin fecha, la asociación no vence por su cuenta.
  for (const expiresAt of [START + 1, 0]) assert.deepEqual(await authorize(expiresAt), [true, undefined, undefined]);
  for (const expiresAt of [START, START - 1]) assert.deepEqual(await authorize(expiresAt), [false, 401, 'Session expired. Sign in again.']);
  assert.equal((await sessions.resolve(sessionHash)).installation_linked_at, null);
});
