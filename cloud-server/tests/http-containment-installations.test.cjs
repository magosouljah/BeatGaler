'use strict';

// E3b: la contención solo conoce el puerto de instalaciones. Estas pruebas usan el puerto en memoria de PostgreSQL.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHttpContainment } = require('../http-containment');
const { createSessionAuthority } = require('../session-authority');
const { createMemorySessionPort } = require('./helpers/session-fixtures.cjs');

const START = 1_800_000_000_000;
const down = async () => { throw new Error('fixture: PostgreSQL is down'); };
const invalidId = async () => { throw Object.assign(new Error('x'), { code: 'INSTALLATION_ID_INVALID' }); };
const coordination = 'Authorization claim coordination is unavailable. Try again shortly.';
const otherAccount = 'This installation belongs to another BeatGaler account.';
const changedOwner = 'This BeatGaler installation changed ownership during sign-in. Start again.';
const expired = 'OAuth sign-in request expired. Start again.';

function response() {
  const res = Object.assign(new EventEmitter(), { statusCode: 200, body: null });
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; return res; };
  res.send = body => { res.body = body; return res; };
  return res;
}

function fixture(t, { env = { BEATGALER_PUBLIC_REGISTRATION: '1' } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-containment-installations-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const users = ['usr_a', 'usr_b'].map(id => ({ id, email: `${id}@example.test`, providers: id === 'usr_a' ? { x: { id: 'x-a' } } : {} }));
  const port = createMemorySessionPort();
  const clock = { now: START };
  const containment = createHttpContainment({
    dataDir: dir, env, now: () => clock.now, sessions: createSessionAuthority(port),
    readIdentity: () => ({
      userById: id => users.find(user => user.id === id) || null,
      userByEmail: email => users.find(user => user.email === email) || null,
    }),
  });
  const bindingsFile = path.join(dir, 'authz-session-bindings.json');
  const bindings = () => (fs.existsSync(bindingsFile) ? JSON.parse(fs.readFileSync(bindingsFile, 'utf8')) : {});

  // Petición ya resuelta, con los dos campos de instalación que da la consulta de la sesión.
  function signed(userId, { installationId = null, owned = true, hash = `hash-${userId}`, body = {}, headers = {} } = {}) {
    return {
      headers: { authorization: 'Bearer token', ...headers }, body,
      beatgalerSessionSecurity: {
        ok: true, innerHash: hash, userId,
        record: { user_id: userId, installation_id: installationId, installation_linked_at: installationId && owned ? new Date(1) : null },
      },
    };
  }

  async function run(guard, req) {
    const res = response();
    let passed = false;
    await guard(req, res, () => { passed = true; });
    return { res, passed, status: res.statusCode, error: res.body?.error ?? res.body };
  }

  async function startFlow(id, req) {
    const res = response();
    await containment.guardOAuthStart(req, res, () => {
      res.json({ ok: true, flow_id: `flow-${id}`, authorization_url: `https://provider.example/authorize?state=state-${id}` });
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return { query: { state: `state-${id}` }, headers: {}, body: {} };
  }
  const pollFlow = (id, req = { headers: {}, body: {} }) => run(containment.guardOAuthPoll, { ...req, body: { flowId: `flow-${id}` } });

  return { containment, port, clock, bindings, bindingsFile, signed, run, startFlow, pollFlow };
}

const anonymous = (body, headers = {}) => ({ headers, body });

test('la consulta de la sesión autoriza su instalación, sin otra lectura, y distingue los dos 403', async t => {
  const { containment, port, run, signed } = fixture(t);
  const body = { beatgalerUserId: 'foreign' };
  const own = signed('usr_a', { installationId: 'own', body });
  assert.equal((await run(containment.installationOwner, own)).passed, true);
  assert.equal(own.body.beatgalerUserId, 'own');
  assert.equal(own.beatgalerAuthorizedInstallationId, 'own');

  const unbound = await run(containment.installationOwner, signed('usr_a', { body }));
  assert.deepEqual([unbound.status, unbound.error, unbound.passed],
    [403, 'This session is not bound to an authorized BeatGaler installation. Sign in again.', false]);
  const lost = await run(containment.installationOwner, signed('usr_a', { installationId: 'own', owned: false, body }));
  assert.deepEqual([lost.status, lost.error, lost.passed],
    [403, 'This installation is not authorized for the signed-in account.', false]);

  // Restaurar o iniciar OAuth con la instalación propia tampoco la consulta.
  for (const guard of [containment.guardSessionRebind, containment.guardOAuthStart]) {
    assert.equal((await run(guard, signed('usr_a', { installationId: 'own', body: { beatgalerUserId: ' own ' } }))).passed, true);
  }
  assert.deepEqual(port.calls, []);
});

test('otra instalación cuesta una lectura, que conserva los 403 y nunca reserva', async t => {
  const { containment, port, run, signed } = fixture(t);
  port.owners.set('of-b', 'usr_b');
  const body = { beatgalerUserId: ' of-b ' };
  for (const [guard, req, error] of [
    [containment.guardRegisterInstallation, anonymous({ ...body, email: 'new@example.test' }), 'This installation is already owned by another BeatGaler account.'],
    [containment.guardLoginInstallation, anonymous({ ...body, email: 'USR_A@example.test' }), otherAccount],
    [containment.guardSessionRebind, signed('usr_a', { installationId: 'own', body: { ...body } }), otherAccount],
    [containment.guardSessionRebind, signed('usr_a', { headers: { 'x-beatgaler-installation-id': 'of-b' } }), otherAccount],
    [containment.guardOAuthStart, signed('usr_a', { body: { ...body } }), otherAccount],
    [containment.guardOAuthStart, anonymous({ ...body, provider: 'x' }), 'This installation is already linked. Sign in using its connected provider.'],
  ]) {
    port.calls.length = 0;
    const result = await run(guard, req);
    assert.deepEqual([result.status, result.error, result.passed], [403, error, false]);
    assert.deepEqual(port.calls, [['owner', 'of-b']]);
  }
  // El dueño, un correo desconocido (que dará 401) o una instalación libre continúan. Varias peticiones a la vez también.
  for (const [installationId, email] of [['of-b', 'usr_b@example.test'], ['of-b', 'unknown@example.test'], ['free', 'usr_a@example.test'], ['free', 'usr_b@example.test']]) {
    assert.equal((await run(containment.guardLoginInstallation, anonymous({ beatgalerUserId: installationId, email }))).passed, true);
  }
  assert.equal((await run(containment.guardRegisterInstallation, anonymous({ beatgalerUserId: 'free' }))).passed, true);
  assert.equal(port.reserved.size, 0);
  assert.equal(port.count('reserve'), 0);
});

test('un fallo de la autoridad es 503: nunca «sin dueño». Un ID no válido es 400', async t => {
  const { containment, port, run, signed } = fixture(t);
  const body = { beatgalerUserId: 'other', provider: 'x', email: 'usr_a@example.test' };
  const requests = () => [
    [containment.guardRegisterInstallation, anonymous({ ...body })],
    [containment.guardLoginInstallation, anonymous({ ...body })],
    [containment.guardSessionRebind, signed('usr_a', { body: { ...body } })],
    [containment.guardOAuthStart, signed('usr_a', { body: { ...body } })],
    [containment.guardOAuthStart, anonymous({ ...body })],
  ];
  for (const [failure, status, error] of [[down, 503, coordination], [invalidId, 400, 'installationId is invalid.']]) {
    port.before.owner = failure;
    for (const [guard, req] of requests()) {
      const result = await run(guard, req);
      assert.deepEqual([result.status, result.error, result.passed], [status, error, false]);
    }
  }
});

test('logout usa la instalación de su sesión; si no tiene, solo una que sea suya', async t => {
  const { containment, port, run, signed } = fixture(t);
  port.owners.set('of-a', 'usr_a').set('of-b', 'usr_b');
  const logout = async (options, expected) => {
    const req = signed('usr_a', options);
    const result = await run(containment.logoutSession, req);
    assert.equal(result.passed, true);
    assert.equal(req.body.beatgalerUserId, expected);
  };
  await logout({ installationId: 'own', body: { beatgalerUserId: 'of-b' } }, 'own');
  await logout({ installationId: 'own', owned: false }, 'own');
  assert.deepEqual(port.calls, []);
  await logout({ body: { beatgalerUserId: ' of-a ' } }, 'of-a');
  await logout({ headers: { 'x-beatgaler-installation-id': 'of-a' } }, 'of-a');
  await logout({ body: { beatgalerUserId: 'of-b' } }, undefined);
  await logout({}, undefined);

  // Un ID que no se puede guardar no impide salir. Si PG no responde, no se finge que la sesión no tenía instalación.
  port.before.owner = invalidId;
  await logout({ body: { beatgalerUserId: 'broken' } }, undefined);
  port.before.owner = down;
  const result = await run(containment.logoutSession, signed('usr_a', { body: { beatgalerUserId: 'of-a' } }));
  assert.deepEqual([result.status, result.res.body?.code, result.passed], [503, 'SESSION_AUTHORITY_UNAVAILABLE', false]);
});

test('el callback reserva antes de contactar con el proveedor y solo libera cuando termina el handler', async t => {
  const { containment, port, startFlow } = fixture(t);
  const req = await startFlow('new', anonymous({ beatgalerUserId: ' fresh ' }));
  const reservation = { installationId: 'fresh', token: 'oauth:flow-new' };
  const provider = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const res = response();
  const running = containment.guardOAuthCallback(async received => {
    assert.deepEqual(port.calls.slice(-1), [['reserve', { ...reservation, userId: null }]]);
    assert.deepEqual(received.beatgalerInstallationReservation, reservation);
    entered.resolve();
    await provider.promise;
  })(req, res);
  await entered.promise;
  // El cliente cierra la conexión a mitad: la reserva sigue, y otro flujo no puede usar la instalación.
  res.emit('close');
  res.emit('finish');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(port.reserved.get('fresh'), 'oauth:flow-new');
  assert.equal(port.count('release'), 0);
  const rival = await startFlow('rival', anonymous({ beatgalerUserId: 'fresh' }));
  const refused = response();
  await containment.guardOAuthCallback(() => assert.fail('la instalación está reservada'))(rival, refused);
  assert.deepEqual([refused.statusCode, refused.body.error],
    [403, 'This installation is already being claimed by another authenticated flow. Try again.']);
  assert.equal(port.reserved.get('fresh'), 'oauth:flow-new', 'el flujo rechazado no libera la reserva ajena');
  provider.resolve();
  await running;
  assert.deepEqual(port.calls.at(-1), ['release', reservation]);
  assert.equal(port.reserved.size, 0);

  // Un handler que falla también la libera; un fallo al liberar no oculta su resultado. La guarda es de un solo uso.
  const failing = await startFlow('failing', anonymous({ beatgalerUserId: 'fresh' }));
  const crash = new Error('handler');
  await assert.rejects(containment.guardOAuthCallback(async () => { throw crash; })(failing, response()), error => error === crash);
  assert.equal(port.reserved.size, 0);
  const replay = response();
  await containment.guardOAuthCallback(() => assert.fail('la guarda ya se consumió'))(failing, replay);
  assert.equal(replay.statusCode, 400);
  port.before.release = down;
  const kept = await startFlow('kept', anonymous({ beatgalerUserId: 'fresh' }));
  assert.equal(await containment.guardOAuthCallback(async () => 'done')(kept, response()), 'done');
});

test('el callback pasa el dueño esperado: el suyo continúa sin reserva y el de otro se rechaza', async t => {
  const { containment, port, signed, startFlow, pollFlow } = fixture(t);
  const callback = async (req, handler) => {
    const res = response();
    await containment.guardOAuthCallback(handler)(req, res);
    return res;
  };
  // Reingreso de quien ya es dueño y tiene ese proveedor. La identidad del proveedor aún debe coincidir.
  port.owners.set('of-a', 'usr_a');
  let owned;
  await callback(await startFlow('owned', anonymous({ beatgalerUserId: 'of-a', provider: 'x' })), req => { owned = req; });
  assert.equal(owned?.beatgalerOAuthExpectedOwnerId, 'usr_a');
  assert.deepEqual(owned.beatgalerInstallationReservation, { installationId: 'of-a', token: 'oauth:flow-owned' });
  assert.equal(port.reserved.size, 0);
  assert.equal(port.count('release'), 0);

  // Cambió de dueño durante el flujo. Antes estaba libre (`claimed`) o la inició una sesión (`changed`).
  const claimed = await startFlow('claimed', anonymous({ beatgalerUserId: 'one' }));
  const changed = await startFlow('changed', signed('usr_a', { body: { beatgalerUserId: 'two' } }));
  port.owners.set('one', 'usr_b').set('two', 'usr_b');
  const never = () => assert.fail('no se debe contactar con el proveedor');
  let res = await callback(claimed, never);
  assert.deepEqual([res.statusCode, res.body], [403, 'This BeatGaler installation was claimed during sign-in. Start again.']);
  res = await callback(changed, never);
  assert.deepEqual([res.statusCode, res.body], [403, changedOwner]);
  assert.equal(port.owners.get('one'), 'usr_b');

  // Sin sesión iniciadora, el primer poll consume la guarda bloqueada, como antes.
  assert.deepEqual([(await pollFlow('claimed')).error, (await pollFlow('claimed')).error], [changedOwner, expired]);
  // Con ella, los demás polls quedan pendientes y solo esa sesión la consume.
  for (const req of [undefined, signed('usr_b'), signed('usr_a', { hash: 'another-session' })]) {
    const pending = await pollFlow('changed', req);
    assert.deepEqual([pending.status, pending.res.body, pending.passed], [200, { ok: true, pending: true }, false]);
  }
  const consumed = await pollFlow('changed', signed('usr_a'));
  assert.deepEqual([consumed.status, consumed.error, consumed.passed], [403, changedOwner, false]);
  assert.equal((await pollFlow('changed', signed('usr_a'))).error, expired);
});

test('si la autoridad no responde a la reserva: 503 sin contactar con el proveedor, y el flujo termina sin decir que hay otro dueño', async t => {
  const { containment, port, bindings, signed, startFlow, pollFlow } = fixture(t);
  port.before.reserve = down;
  const req = await startFlow('down', signed('usr_a', { body: { beatgalerUserId: 'fresh' } }));
  const res = response();
  await containment.guardOAuthCallback(() => assert.fail('no se debe contactar con el proveedor'))(req, res);
  assert.deepEqual([res.statusCode, res.body.error], [503, coordination]);
  // El COMMIT pudo aplicarse, así que se intenta liberar.
  assert.deepEqual(port.calls.at(-1), ['release', { installationId: 'fresh', token: 'oauth:flow-down' }]);
  // `state` ya se consumió, así que el flujo ha terminado. Solo lo sabe, una vez, quien lo inició.
  for (const other of [undefined, signed('usr_b'), signed('usr_a', { hash: 'another-session' })]) {
    assert.deepEqual((await pollFlow('down', other)).res.body, { ok: true, pending: true });
  }
  const ended = await pollFlow('down', signed('usr_a'));
  assert.deepEqual([ended.status, ended.error, ended.passed], [400, expired, false]);
  assert.equal('oauth-flow:flow-down' in bindings(), false, 'el iniciador consume la guarda');

  // Cuando PG se recupera, un flujo nuevo funciona.
  delete port.before.reserve;
  const again = await startFlow('again', signed('usr_a', { body: { beatgalerUserId: 'fresh' } }));
  assert.equal(await containment.guardOAuthCallback(async () => 'done')(again, response()), 'done');
  assert.equal((await pollFlow('again', signed('usr_a'))).passed, true);
});

test('el poll entrega al núcleo el plazo de la guarda y no cambia su respuesta', async t => {
  const { containment, clock, bindings, startFlow } = fixture(t);
  await startFlow('late', anonymous({ beatgalerUserId: 'late' }));
  const req = { headers: {}, body: { flowId: 'flow-late' } };
  const res = response();
  containment.guardOAuthPoll(req, res, () => {
    assert.deepEqual([req.body.beatgalerUserId, req.beatgalerOAuthExpiresAt], ['late', START + 10 * 60_000]);
    // Si el vínculo se confirmó, el resultado se entrega aunque el flujo venza después.
    clock.now = req.beatgalerOAuthExpiresAt;
    res.json({ ok: true, token: 'issued', user: { id: 'usr_a' } });
  });
  assert.deepEqual([res.statusCode, res.body.token], [200, 'issued']);
  res.emit('finish');
  assert.equal('oauth-flow:flow-late' in bindings(), false);
});

test('el flujo puede renovar su reserva con el dueño esperado; perderla es un rechazo', async t => {
  const { containment, port, signed, startFlow } = fixture(t);
  const run = async (req, handler) => containment.guardOAuthCallback(handler)(req, response());
  await run(await startFlow('session', signed('usr_a', { body: { beatgalerUserId: 'mine' } })), async req => {
    await req.beatgalerRenewInstallation();
    assert.deepEqual(port.calls.at(-1), ['renew', { installationId: 'mine', token: 'oauth:flow-session', userId: 'usr_a' }]);
    // La misma cuenta la vinculó mientras tanto.
    port.owners.set('mine', 'usr_a');
    await assert.doesNotReject(req.beatgalerRenewInstallation());
  });
  await run(await startFlow('new', anonymous({ beatgalerUserId: 'free' })), async req => {
    port.reserved.set('free', 'signup:rival');
    await assert.rejects(req.beatgalerRenewInstallation(), { code: 'INSTALLATION_CLAIM_BUSY' });
  });
});

test('el archivo de guardas conserva las asociaciones antiguas, pero no las usa ni escribe otras', async t => {
  const { containment, bindings, bindingsFile, run, signed, startFlow } = fixture(t);
  const legacy = { 'hash-usr_a': { installationId: 'legacy', tenantId: 'usr_a', boundAt: 1, expiresAt: START * 2 } };
  fs.writeFileSync(bindingsFile, JSON.stringify(legacy));
  const req = signed('usr_a', { body: { beatgalerUserId: 'legacy' } });
  assert.equal((await run(containment.installationOwner, req)).status, 403);
  await startFlow('kept', anonymous({ beatgalerUserId: 'fresh' }));
  const saved = bindings();
  assert.deepEqual(saved['hash-usr_a'], legacy['hash-usr_a']);
  assert.deepEqual(Object.keys(saved).sort(), ['hash-usr_a', 'oauth-flow:flow-kept', 'oauth:state-kept']);
});
