'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { sha256String, accountsDataPath } = require('../auth-helpers');
const { createHttpContainment } = require('../http-containment');
const { installLegacyJsonCompatibility } = require('../control-plane-json-compat');
const { IdentitySnapshot, virtualIdentity } = require('../identity-store');
const { createAccountLifecycleRuntime } = require('../account-lifecycle');
const { SESSION_TTL_MS } = require('../session-authority');
const { resolveRequest } = require('./helpers/session-fixtures.cjs');

const now = 1_800_000_000_000;
const token = 'containment-token';
const hash = sha256String(token);
const INSTALLATION = 'inst-1';

function store(userId, email, { expiresAt = now + 1000, extraUsers = [] } = {}) {
  return {
    users: [{ id: userId, email, providers: { x: { id: 'px' } } }, ...extraUsers],
    sessions: { [hash]: { userId, expiresAt, installationId: INSTALLATION, details: { c: 1 } } },
  };
}

function fixture(t, { virtual, initial = store('usr_a', 'A@Example.test'), readIdentity } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-containment-id-'));
  const file = accountsDataPath(dir);
  const persistent = path.join(dir, 'cloud-data.json');
  const cloud = { linkedAccounts: { [INSTALLATION]: { beatgalerAccountId: 'usr_a' } }, beatTopics: {} };
  let uninstall;
  t.after(() => { uninstall?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  if (virtual) {
    uninstall = installLegacyJsonCompatibility({
      fsModule: fs, authPath: file, persistentPath: persistent, initialAuth: initial, initialPersistent: cloud,
      runtime: { saveAuthSnapshot() {}, savePersistentSnapshot() {} },
    });
  } else {
    fs.writeFileSync(file, JSON.stringify(initial));
    fs.writeFileSync(persistent, JSON.stringify(cloud));
  }
  const containment = createHttpContainment({ dataDir: dir, env: {}, now: () => now, readIdentity: readIdentity ?? uninstall?.readIdentity });
  // Devuelve la función que publica el cambio (en virtual, el rename confirma).
  const commit = value => {
    if (virtual) {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(value));
      return () => fs.renameSync(`${file}.tmp`, file);
    }
    fs.writeFileSync(file, JSON.stringify(value));
    return () => {};
  };
  // Cada consulta es una petición nueva que pasa por el resolvedor real.
  const signed = (extra = {}) => resolveRequest(
    { method: 'GET', path: '/probe', headers: { authorization: `Bearer ${token}` }, body: {}, ...extra },
    { dataDir: dir, now: () => now });
  return { dir, file, containment, commit, signed };
}

function response() {
  const res = { statusCode: 200, body: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; return res; };
  res.once = () => {};
  return res;
}

const confirmed = { hash, userId: 'usr_a', expiresAt: now + 500 };

for (const virtual of [true, false]) {
  const mode = virtual ? 'virtual' : 'json';

  test(`authenticate decide sesión, vencimiento y usuario como hoy (${mode})`, async t => {
    const f = fixture(t, { virtual });
    const ok = f.containment.authenticate(await f.signed(), response());
    assert.equal(ok.key, hash);
    assert.equal(ok.user.id, 'usr_a');
    assert.equal(ok.session.user_id, 'usr_a');

    // Un Bearer vigente en el archivo no acredita nada si el resolvedor no se ejecutó para esa petición.
    assert.equal(f.containment.authenticate({ headers: { authorization: `Bearer ${token}` }, body: {} }, response()), null);

    let res = response();
    assert.equal(f.containment.authenticate(await f.signed({ headers: { authorization: 'Bearer other' } }), res), null);
    assert.equal(res.statusCode, 401);

    f.commit(store('usr_a', 'a@example.test', { expiresAt: now }))();
    res = response();
    assert.equal(f.containment.authenticate(await f.signed(), res), null, 'expiresAt == now está vencida');
    assert.equal(res.statusCode, 401);

    const orphan = store('usr_a', 'a@example.test');
    orphan.sessions[hash].userId = 'usr_missing';
    f.commit(orphan)();
    res = response();
    assert.equal(f.containment.authenticate(await f.signed(), res), null, 'sesión sin usuario');
    assert.equal(res.statusCode, 401);
  });

  test(`un cambio del almacén se ve en la petición siguiente solo tras confirmar (${mode})`, async t => {
    const f = fixture(t, { virtual });
    assert.equal(f.containment.authenticate(await f.signed(), response()).user.id, 'usr_a');
    const publish = f.commit(store('usr_b', 'b@example.test'));
    if (virtual) assert.equal(f.containment.authenticate(await f.signed(), response()).user.id, 'usr_a', 'staged no es visible');
    publish();
    assert.equal(f.containment.authenticate(await f.signed(), response()).user.id, 'usr_b');
    // La instalación sigue enlazada a usr_a, que ya no existe: enlace huérfano.
    assert.equal(f.containment.authorizeSessionInstallation(await f.signed(), response()), null);
  });

  test(`enlace huérfano, propietario y candidato de login se resuelven por el almacén (${mode})`, async t => {
    const extra = [{ id: 'usr_c', email: 'c@example.test', providers: { x: { id: 'px' } } }];
    const f = fixture(t, { virtual, initial: store('usr_a', 'A@Example.test', { extraUsers: extra }) });
    const good = f.containment.authorizeSessionInstallation(await f.signed(), response());
    assert.equal(good.account.beatgalerAccountId, 'usr_a');

    // findLoginUser: el correo se normaliza; otro dueño de la instalación => 403.
    let res = response(); let nexted = false;
    await f.containment.guardLoginInstallation({ body: { beatgalerUserId: INSTALLATION, email: ' C@Example.TEST ' } }, res, () => { nexted = true; });
    assert.equal(res.statusCode, 403);
    assert.equal(nexted, false);
    res = response(); nexted = false;
    await f.containment.guardLoginInstallation({ body: { beatgalerUserId: INSTALLATION, identifier: 'A@example.test' } }, res, () => { nexted = true; });
    assert.equal(nexted, true);

    // guardOAuthStart sin token: el dueño debe tener el proveedor vinculado.
    res = response(); nexted = false;
    f.containment.guardOAuthStart({ headers: {}, body: { beatgalerUserId: INSTALLATION, provider: 'x' } }, res, () => { nexted = true; });
    assert.equal(nexted, true);
    res = response(); nexted = false;
    f.containment.guardOAuthStart({ headers: {}, body: { beatgalerUserId: INSTALLATION, provider: 'google' } }, res, () => { nexted = true; });
    assert.equal(res.statusCode, 403);
    assert.equal(nexted, false);

    // Con el dueño presente, registrar la instalación se rechaza.
    res = response(); nexted = false;
    await f.containment.guardRegisterInstallation({ body: { beatgalerUserId: INSTALLATION, email: 'n@example.test' } }, res, () => { nexted = true; });
    assert.equal(res.statusCode, 403);
    assert.equal(nexted, false);

    f.commit(store('usr_c', 'c@example.test'))();
    assert.equal(f.containment.authorizeSessionInstallation(await f.signed(), response()), null);
    // Enlace huérfano (su dueño ya no existe): no bloquea un registro nuevo.
    res = response(); nexted = false;
    await f.containment.guardRegisterInstallation({ body: { beatgalerUserId: INSTALLATION, email: 'n@example.test' } }, res, () => { nexted = true; });
    assert.equal(nexted, true);
  });

  test(`bindSessionInstallation rechaza una sesión de otro usuario y no escribe bindings (${mode})`, async t => {
    const extra = [{ id: 'usr_a', email: 'a@example.test', providers: {} }];
    const f = fixture(t, { virtual, initial: store('usr_c', 'c@example.test', { extraUsers: extra }) });
    assert.equal(f.containment.bindSessionInstallation({ ...confirmed, userId: 'usr_c' }, INSTALLATION), false);
    // La sesión es de usr_c y la respuesta de usr_a (dueño de la instalación): no se vincula.
    const req = await f.signed({ body: { beatgalerUserId: INSTALLATION } });
    const res = response();
    f.containment.bindSessionOnSuccess(req, res, () => {});
    res.json({ token, user: { id: 'usr_a' } });
    assert.equal(fs.existsSync(path.join(f.dir, 'authz-session-bindings.json')), false);
  });

  test(`bindSessionInstallation exige sesión del propietario esperado (${mode})`, async t => {
    const f = fixture(t, { virtual });
    assert.equal(f.containment.bindSessionInstallation(confirmed, INSTALLATION), true);
    assert.equal(f.containment.bindSessionInstallation({ ...confirmed, userId: 'usr_b' }, INSTALLATION), false);
    assert.equal(f.containment.bindSessionInstallation(null, INSTALLATION), false);

    const bindings = () => JSON.parse(fs.readFileSync(path.join(f.dir, 'authz-session-bindings.json'), 'utf8'));
    const bind = async payload => {
      const res = response();
      f.containment.bindSessionOnSuccess(await f.signed({ body: { beatgalerUserId: INSTALLATION } }), res, () => {});
      res.json(payload);
    };
    // La sesión es de usr_a y la respuesta de otra cuenta: no cambia el vínculo.
    const before = bindings();
    await bind({ user: { id: 'usr_b' } });
    assert.deepEqual(bindings(), before);
    // Sesión de la petición: usa el dueño y el vencimiento de su fila.
    await bind({ user: { id: 'usr_a' } });
    assert.deepEqual(bindings()[hash], { installationId: INSTALLATION, tenantId: 'usr_a', boundAt: now, expiresAt: now + 1000 });
    // Tras una rotación, la respuesta repite el alias presentado: el vínculo sigue en el hash interno, con el plazo de PG.
    const alias = 'sessr_presented-alias';
    const rotated = await f.signed({ body: { beatgalerUserId: INSTALLATION } });
    rotated.beatgalerSessionSecurity = { ...rotated.beatgalerSessionSecurity, presentedToken: alias, rotated: true };
    const saved = Object.keys(bindings());
    const aliasResponse = response();
    f.containment.bindSessionOnSuccess(rotated, aliasResponse, () => {});
    aliasResponse.json({ token: alias, user: { id: 'usr_a' } });
    assert.deepEqual(Object.keys(bindings()), saved);
    assert.equal(bindings()[sha256String(alias)], undefined);
    assert.equal(bindings()[hash].expiresAt, now + 1000);
    // Sesión nueva: la respuesta contiene su token solo después de confirmarla.
    await bind({ token: 'issued', user: { id: 'usr_a' } });
    assert.equal(bindings()[sha256String('issued')].tenantId, 'usr_a');
    assert.equal(bindings()[sha256String('issued')].expiresAt, now + SESSION_TTL_MS);
  });
}

test('authenticate entrega copias aisladas del índice virtual', async t => {
  const f = fixture(t, { virtual: true });
  const first = f.containment.authenticate(await f.signed(), response());
  first.user.providers.x.id = 'mutado';
  first.session.details.c = 99;
  const second = f.containment.authenticate(await f.signed(), response());
  assert.equal(second.user.providers.x.id, 'px');
  assert.equal(second.session.details.c, 1);
  assert.equal(virtualIdentity(fs, f.file).userById('usr_a').providers.x.id, 'px');
});

test('una escritura directa sin rename al archivo final se lee por la vía heredada', async t => {
  const f = fixture(t, { virtual: true });
  fs.writeFileSync(f.file, JSON.stringify(store('usr_direct', 'direct@example.test')));
  assert.equal(f.containment.authenticate(await f.signed(), response()).user.id, 'usr_direct');
});

test('los lectores de cuentas usan el puerto inyectado aunque fs contenga otra identidad', async t => {
  const initial = store('usr_a', 'fs@example.test', { expiresAt: now });
  const injected = store('usr_a', 'port@example.test', {
    extraUsers: [{ id: 'usr_b', email: 'other@example.test' }],
  });
  const snapshot = new IdentitySnapshot(injected);
  const readIdentity = () => ({
    userById: id => snapshot.userById(id),
    userByEmail: email => snapshot.userByEmail(email),
    copy: () => snapshot.copy(),
    copyUsersWhere: keep => snapshot.copyUsersWhere(keep),
  });
  const { dir, containment } = fixture(t, { virtual: true, initial, readIdentity });
  const options = { dataDir: dir, env: {}, now: () => now, readIdentity };

  // La sesión ya está resuelta (como con PG) y `fs` solo contiene una sesión vencida. La cuenta sale del puerto inyectado.
  const request = () => ({
    headers: { authorization: `Bearer ${token}` }, body: {},
    beatgalerSessionSecurity: { ok: true, innerHash: hash, userId: 'usr_a', record: { user_id: 'usr_a' } },
  });

  const deliveries = [];
  const lifecycle = createAccountLifecycleRuntime({
    ...options, emailNotifier: async ({ to }) => { deliveries.push(to); },
  }).api;
  assert.equal(lifecycle.session.sessionInfoFromRequest(request())?.user.email, 'port@example.test');
  assert.deepEqual(lifecycle.state.accountsSnapshot(), { users: injected.users });
  assert.deepEqual(lifecycle.state.accountsUsersWhere(id => id === 'usr_b'), injected.users.slice(1));
  await lifecycle.password.requestPasswordReset({ body: { email: 'other@example.test' } }, response());
  assert.deepEqual(deliveries, ['other@example.test']);

  assert.equal(containment.authenticate(request(), response())?.user.email, 'port@example.test');
  const login = response();
  let nexted = false;
  await containment.guardLoginInstallation(
    { body: { beatgalerUserId: INSTALLATION, email: 'other@example.test' } },
    login, () => { nexted = true; },
  );
  assert.equal(login.statusCode, 403);
  assert.equal(nexted, false);
});
