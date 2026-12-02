'use strict';

// X126: antes de que X pueda confirmar nada, la sesión que inicia el vínculo se valida con la misma autoridad que usa el
// núcleo (PG y listas locales), a través del flujo real (inicio, callback y parche de fetch). Reautenticar solo verifica.
const assert = require('node:assert/strict');

const identities = {
  'https://api.x.com/2/users/me': { data: { id: 'x-subject', username: 'handle' } },
  'https://openidconnect.googleapis.com/v1/userinfo': { sub: 'google-subject', email: 'link@example.test', email_verified: true },
};
// Debe existir antes de instalar el módulo, que envuelve este fetch.
globalThis.fetch = async url => Response.json(identities[String(url)]);

const { createGuardContext } = require('../account-route-guards');
const { installAuthPublicRegistrationHardening } = require('../auth-public-registration-hardening');

async function main() {
  const routes = new Map();
  const ctx = createGuardContext();
  const next = (route, ...handlers) => { routes.set(route, handlers); };
  const application = {
    post(route, ...handlers) { ctx.entries.authPublicRegistrationHardening.post.call({ next, ctx }, route, handlers); },
    get(route, ...handlers) { ctx.entries.authPublicRegistrationHardening.get.call({ next, ctx }, route, handlers); },
  };
  let session = { userId: 'usr_link', sessionHash: 'initiating-session-hash' };
  let refuse = false;
  const prepared = [];
  const resolved = [];
  let resolve = async () => ({ user_id: 'usr_link' });
  installAuthPublicRegistrationHardening(ctx, {
    env: {},
    sessions: { resolve(hash) { resolved.push(hash); return resolve(); }, installations: { check: async () => true } },
    getAccountLifecycle: () => ({ api: {
      session: { sessionInfoFromRequest: () => session },
      state: { accountsSnapshot: () => ({ users: [], sessions: {} }), deletedUserIds: new Set() },
    } }),
    getProviderIdentityAuthority: () => ({
      async prepare(input) {
        prepared.push(input);
        if (refuse) throw Object.assign(new Error('refused'), { code: 'OAUTH_LINK_SESSION_INVALID' });
      },
    }),
  });

  const response = resolve => ({
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { resolve(body); return this; },
    send(body) { resolve(body); return this; },
  });
  const run = (handlers, req, res) => {
    const step = index => handlers[index]?.(req, res, () => step(index + 1));
    step(0);
  };

  let sequence = 0;
  let renew = async () => {}; // Lo que deja la contención en la petición al reservar la instalación.
  let enterSignIn; // Lo que deja save-slots (S2) en la vuelta; sin él no hay límite.
  const entered = [];
  async function link(provider, body = {}) {
    const state = `state-${++sequence}`;
    application.post('/auth/oauth/start', (_req, res) => res.json({
      ok: true, authorization_url: `https://provider.example/authorize?state=${state}&scope=users.read`,
    }));
    await new Promise(resolve => run(routes.get('/auth/oauth/start'), { body: { provider, ...body }, headers: {} }, response(resolve)));
    // Entre el inicio y la vuelta del proveedor, la petición ya no lleva sesión.
    const initiating = session;
    session = null;
    const url = provider === 'x' ? 'https://api.x.com/2/users/me' : 'https://openidconnect.googleapis.com/v1/userinfo';
    application.get('/auth/oauth/:provider/callback', (req, res) => {
      req.beatgalerRenewInstallation = renew;
      req.beatgalerEnterSignIn = enterSignIn;
      void globalThis.fetch(url).then(result => res.send(result), error => res.send(error));
    });
    const result = await new Promise(resolve => run(routes.get('/auth/oauth/:provider/callback'),
      { params: { provider }, query: { state }, headers: {} }, response(resolve)));
    session = initiating;
    return result;
  }

  for (const provider of ['x', 'google']) {
    refuse = false;
    const allowed = await link(provider);
    assert.equal(allowed.status, 200, provider);
    assert.equal(prepared.at(-1).provider, provider);
    assert.equal(prepared.at(-1).linkUserId, 'usr_link');
    assert.equal(prepared.at(-1).linkSessionHash, 'initiating-session-hash', provider);

    refuse = true;
    const denied = await link(provider);
    assert.equal(denied.status, 403, provider);
    assert.equal((await denied.json()).error, 'OAUTH_LINK_SESSION_INVALID', provider);

    // La autoridad (PG o una lista local) la rechaza, es de otro usuario o no responde: no se prepara nada.
    refuse = false;
    const before = prepared.length;
    for (const [answer, status, code] of [
      [async () => null, 403, 'OAUTH_LINK_SESSION_INVALID'],
      [async () => ({ user_id: 'usr_other' }), 403, 'OAUTH_LINK_SESSION_INVALID'],
      [async () => { throw Object.assign(new Error('down'), { code: 'SESSION_AUTHORITY_UNAVAILABLE' }); }, 503, 'SESSION_AUTHORITY_UNAVAILABLE'],
    ]) {
      resolve = answer;
      const stopped = await link(provider);
      assert.deepEqual([stopped.status, (await stopped.json()).error], [status, code], provider);
      assert.equal(resolved.at(-1), 'initiating-session-hash');
    }
    resolve = async () => ({ user_id: 'usr_link' });

    // E3: la reserva se renueva antes de preparar nada. Si se perdió o PG no responde, el núcleo recibe ese error.
    for (const code of [null, 'INSTALLATION_CLAIM_BUSY', 'SESSION_AUTHORITY_UNAVAILABLE']) {
      const count = prepared.length;
      let renewed = 0;
      renew = async () => {
        assert.equal(prepared.length, count, 'se renueva antes de preparar');
        renewed += 1;
        if (code) throw Object.assign(new Error(code), { code });
      };
      const result = await link(provider);
      assert.equal(renewed, 1, provider);
      assert.equal(code ? result.code : result.status, code ?? 200, provider);
      assert.equal(prepared.length, code ? count : count + 1, provider);
    }
    // Sin la renovación en la petición, el flujo termina. Nunca se omite.
    const count = prepared.length;
    renew = undefined;
    assert.equal((await link(provider)).code, 'SESSION_AUTHORITY_UNAVAILABLE', provider);
    assert.equal(prepared.length, count, provider);
    prepared.length = before;

    // Reautenticar recibe la identidad sin pasar por la preparación, que podría vincularla. Tampoco necesita renovar.
    const verified = await link(provider, { purpose: 'reauth' });
    renew = async () => {};
    assert.equal(verified.status, 200, provider);
    assert.equal(prepared.length, before, provider);

    // S2 (main): un vínculo también ocupa un turno de su cuenta; sin turno libre no se prepara nada.
    enterSignIn = account => { entered.push(account); return false; };
    const busy = await link(provider);
    enterSignIn = undefined;
    assert.equal(busy.code, 'AUTH_SAVES_BUSY', provider);
    assert.deepEqual(entered.splice(0), ['usr_link'], provider);
    assert.equal(prepared.length, before, provider);
  }

  // Un inicio de sesión sin sesión previa no es un vínculo.
  session = null;
  refuse = false;
  const checks = resolved.length;
  assert.equal((await link('google')).status, 200);
  assert.equal(resolved.length, checks);
  assert.deepEqual([prepared.at(-1).linkUserId, prepared.at(-1).linkSessionHash], [null, null]);
  console.log('oauth-link-session: PASS');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
