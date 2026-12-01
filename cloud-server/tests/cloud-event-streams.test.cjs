'use strict';

// E2b: el canje del ticket SSE frente a una revocación simultánea, sin las listas locales (que se retiran en E5).
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { sha256String } = require('../auth-helpers');
const { createEventStreams } = require('../cloud-event-streams');
const { createSessionAuthority } = require('../session-authority');
const { createMemorySessionPort } = require('./helpers/session-fixtures.cjs');

// Un stream abierto mantiene temporizadores. Cerrarlos todos permite que una aserción fallida termine la prueba.
const responses = [];
test.afterEach(() => { for (const res of responses.splice(0)) res.end(); });

function response() {
  const res = new EventEmitter();
  responses.push(res);
  return Object.assign(res, {
    statusCode: 200, body: null, chunks: [], destroyed: false,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; res.emit('close'); return res; },
    setHeader() {}, flushHeaders() {},
    write(chunk) { res.chunks.push(chunk); },
    end() { res.ended = true; res.emit('close'); },
  });
}

async function fixture() {
  const port = createMemorySessionPort();
  const sessions = createSessionAuthority(port);
  const token = await sessions.issue({ userId: 'usr_1', installation: { installationId: 'install_1' } });
  const sessionHash = sha256String(token);
  const streams = createEventStreams({
    sessions, safeRequestId: value => value, authenticatedInstallation: () => ({ beatgalerUserId: 'install_1' }),
  });
  const issued = response();
  streams.issueTicket({ beatgalerSessionSecurity: { ok: true, innerHash: sessionHash, userId: 'usr_1' } }, issued);
  const open = async (res, beatgalerUserId = 'install_1') => {
    await streams.open({ query: { ticket: issued.body.ticket, beatgalerUserId } }, res);
    return res;
  };
  return { port, sessions, sessionHash, open };
}

test('una revocación durante el canje rechaza el ticket aunque PG respondiera antes con la sesión vigente', async () => {
  const { port, sessions, sessionHash, open } = await fixture();
  const originalResolve = port.resolve;
  let first = true;
  port.resolve = async hash => {
    const row = await originalResolve(hash);
    if (first) {
      first = false;
      await sessions.revoke({ userId: 'usr_1', sessionHash });
      await new Promise(resolve => setImmediate(resolve));
    }
    return row;
  };
  // `createSessionAuthority` llama al método actual del puerto, así que la sustitución surte efecto.
  const res = await open(response());
  assert.deepEqual([res.statusCode, res.body?.code, res.chunks], [401, 'SESSION_INVALID', []]);
});

test('una respuesta anterior a la revocación no abre el stream: decide una sola lectura posterior', async () => {
  const { port, sessions, sessionHash, open } = await fixture();
  const originalResolve = port.resolve;
  const answer = Promise.withResolvers();
  const read = Promise.withResolvers();
  let calls = 0;
  port.resolve = async hash => {
    calls += 1;
    if (calls === 1) {
      const row = await originalResolve(hash);
      read.resolve();
      await answer.promise;
      return row;
    }
    return originalResolve(hash);
  };
  const res = response();
  const opening = open(res);
  await read.promise;
  await sessions.revoke({ userId: 'usr_1', sessionHash });
  answer.resolve();
  await opening;
  assert.deepEqual([res.statusCode, res.body?.code, res.chunks], [401, 'SESSION_INVALID', []]);
  assert.equal(calls, 2, 'el aviso no consulta por su cuenta');
});

test('el stream se abre con la sesión vigente, se cierra al revocarla y deja de observar al desconectarse', async () => {
  const { port, sessions, sessionHash, open } = await fixture();
  const res = await open(response());
  assert.equal(res.chunks.length, 1);
  await sessions.revoke({ userId: 'usr_other', sessionHash });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(res.ended, undefined);
  await sessions.revoke({ userId: 'usr_1', sessionHash });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(res.ended, true);
  const before = port.count('resolve');
  sessions.notifyRevoked('usr_1');
  assert.equal(port.count('resolve'), before);
});

test('el ticket es de un solo uso y solo vale para su instalación; si el cliente se va durante el canje, no se abre', async () => {
  const other = await fixture();
  assert.equal((await other.open(response(), 'install_2')).statusCode, 401);
  assert.equal((await other.open(response())).statusCode, 401);
  assert.equal(other.port.count('resolve'), 0);

  const gone = await fixture();
  const res = response();
  gone.port.before.resolve = async () => { res.destroyed = true; res.emit('close'); };
  await gone.open(res);
  assert.deepEqual([res.chunks, res.body], [[], null]);
  const before = gone.port.count('resolve');
  gone.sessions.notifyRevoked('usr_1');
  assert.equal(gone.port.count('resolve'), before, 'no quedan observadores');
});

test('E3: un ticket exige que la sesión siga en su instalación y que su usuario sea el dueño', async () => {
  const notAuthorized = { error: 'This installation is not authorized for the signed-in account.' };
  for (const change of [
    ({ port }) => { port.owners.set('install_1', 'usr_2'); },
    ({ port }) => { port.owners.delete('install_1'); },
    ({ port, sessionHash }) => { port.owners.set('install_2', 'usr_1'); port.rows.get(sessionHash).installation_id = 'install_2'; },
  ]) {
    const stream = await fixture();
    change(stream);
    const res = await stream.open(response());
    assert.deepEqual([res.statusCode, res.body, res.chunks], [403, notAuthorized, []]);
  }
  // Sin sesión sigue siendo 401, y un fallo de la autoridad, 503.
  const revoked = await fixture();
  revoked.port.owners.clear();
  revoked.port.rows.clear();
  assert.equal((await revoked.open(response())).statusCode, 401);
  const offline = await fixture();
  offline.port.before.resolve = async () => { throw new Error('down'); };
  assert.equal((await offline.open(response())).statusCode, 503);
});

test('E3: disconnect y logout en este proceso cierran los streams de esa instalación; el resto sigue abierto', async () => {
  for (const command of ['unlink', 'revoke']) {
    const { port, sessions, sessionHash, open } = await fixture();
    const res = await open(response());
    assert.equal(res.ended, undefined);
    // Otra sesión de la misma cuenta, en la misma instalación, la desvincula.
    const other = sha256String(await sessions.issue({ userId: 'usr_1', installation: { installationId: 'install_1' } }));
    const target = command === 'unlink' ? sessions.installations : sessions;
    await target[command]({ userId: 'usr_1', sessionHash: other, installationId: 'install_1' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(port.rows.has(sessionHash), true, 'la sesión del stream sigue viva');
    assert.equal(res.ended, true, command);
  }
  const { sessions, open } = await fixture();
  const res = await open(response());
  const elsewhere = sha256String(await sessions.issue({ userId: 'usr_1', installation: { installationId: 'install_2' } }));
  await sessions.installations.unlink({ userId: 'usr_1', sessionHash: elsewhere, installationId: 'install_2' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(res.ended, undefined);
  res.end();
});

test('E3: un disconnect durante el canje lo rechaza con 403 aunque la consulta ya hubiera respondido', async () => {
  const { port, sessions, open } = await fixture();
  const other = sha256String(await sessions.issue({ userId: 'usr_1', installation: { installationId: 'install_1' } }));
  const { resolve } = port;
  let first = true;
  port.resolve = async hash => {
    const row = await resolve(hash);
    if (first) {
      first = false;
      await sessions.installations.unlink({ userId: 'usr_1', sessionHash: other, installationId: 'install_1' });
    }
    return row;
  };
  const res = await open(response());
  assert.deepEqual([res.statusCode, res.chunks], [403, []]);
});

// Ejecuta `change` después de la primera lectura del canje y antes de que su respuesta llegue al stream.
function duringRedeem(port, change) {
  const { resolve } = port;
  let calls = 0;
  port.resolve = async hash => {
    calls += 1;
    if (calls > 1) return resolve(hash);
    const answer = await resolve(hash).then(value => () => value, error => () => { throw error; });
    await change();
    await new Promise(setImmediate);
    return answer();
  };
  return () => calls;
}

test('E3: si la lectura que sigue a un aviso falla, 503 y nunca 401; si falló la anterior, decide la posterior', async () => {
  // Con el aviso de otra sesión de la cuenta: la del ticket sigue viva y autorizada.
  const broken = await fixture();
  const elsewhere = sha256String(await broken.sessions.issue({ userId: 'usr_1' }));
  const calls = duringRedeem(broken.port, async () => {
    broken.port.before.resolve = async () => { throw new Error('down'); };
    await broken.sessions.revoke({ userId: 'usr_1', sessionHash: elsewhere });
  });
  const refused = await broken.open(response());
  assert.deepEqual([refused.statusCode, refused.body?.code, refused.chunks], [503, 'SESSION_AUTHORITY_UNAVAILABLE', []]);
  assert.equal(calls(), 2);
  assert.equal(broken.port.rows.has(broken.sessionHash), true, 'la sesión del ticket sigue viva');

  const recovered = await fixture();
  recovered.port.before.resolve = async () => { throw new Error('down'); };
  duringRedeem(recovered.port, async () => {
    delete recovered.port.before.resolve;
    recovered.sessions.notifyRevoked('usr_1');
  });
  const opened = await recovered.open(response());
  assert.deepEqual([opened.statusCode, opened.chunks.length, opened.ended], [200, 1, undefined]);
});

test('E3: un vínculo confirmado o dudoso durante el canje obliga a leer de nuevo', async () => {
  for (const uncertain of [false, true]) {
    const { port, sessions, sessionHash, open } = await fixture();
    if (uncertain) {
      const { link } = port.installations;
      port.installations.link = async input => { await link(input); throw new Error('fixture: lost COMMIT acknowledgement'); };
    }
    duringRedeem(port, async () => {
      const moving = sessions.installations.link({ userId: 'usr_1', sessionHash, installation: { installationId: 'install_2' } });
      if (uncertain) await assert.rejects(moving);
      else await moving;
    });
    const res = await open(response());
    assert.deepEqual([res.statusCode, res.chunks], [403, []], `dudoso: ${uncertain}`);
  }
  // Un login devuelve la instalación a la sesión del ticket, que la lectura anterior daba por perdida.
  const { port, sessions, open } = await fixture();
  port.owners.delete('install_1');
  duringRedeem(port, () => sessions.issue({ userId: 'usr_1', installation: { installationId: 'install_1' } }));
  const res = await open(response());
  assert.deepEqual([res.statusCode, res.chunks.length], [200, 1]);
});

test('E3: con el stream abierto, mover su sesión lo cierra; los demás vínculos y logins no añaden consultas', async () => {
  for (const uncertain of [false, true]) {
    const { port, sessions, sessionHash, open } = await fixture();
    const other = sha256String(await sessions.issue({ userId: 'usr_1', installation: { installationId: 'install_2' } }));
    const res = await open(response());
    const before = port.count('resolve');
    await sessions.installations.link({ userId: 'usr_1', sessionHash, installation: { installationId: 'install_1' } });
    await sessions.installations.link({ userId: 'usr_1', sessionHash: other, installation: { installationId: 'install_3' } });
    await sessions.issue({ userId: 'usr_1', installation: { installationId: 'install_1' } });
    await new Promise(setImmediate);
    assert.equal(port.count('resolve'), before);
    assert.equal(res.ended, undefined);

    // Con el acuse perdido, la comprobación posterior no responde: sin confirmar la autorización, se cierra.
    if (uncertain) {
      port.before.link = async () => { throw new Error('fixture: lost COMMIT acknowledgement'); };
      port.before.resolve = async () => { throw new Error('down'); };
    }
    const moving = sessions.installations.link({ userId: 'usr_1', sessionHash, installation: { installationId: 'install_2' } });
    if (uncertain) await assert.rejects(moving);
    else await moving;
    await new Promise(setImmediate);
    assert.equal(res.ended, true, `dudoso: ${uncertain}`);
  }
});

test('E3: la comprobación periódica cierra el stream si otro proceso cambió el dueño', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { port, open } = await fixture();
  const res = await open(response());
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(res.ended, undefined);
  port.owners.set('install_1', 'usr_2');
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(res.ended, true);
});
