'use strict';

// E5 · P1. Characterizes the CURRENT behavior that E5 changes, through the real server.js (JSON mode, loopback, no PG).
// It does not fix the final goldens of decision B, nor the fixes. Every assertion that P10 must invert is marked
// «P10 INVIERTE (§x)»: P10 changes that assertion, with its section, and nothing else. It does not repeat the survival
// tests or the preload of X139 (branch local/fix-caida-20261201).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { attempts } = require('./helpers/catalog-net-guard.cjs');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { createEmailVerificationFakePool } = require('./email-verification-fake-pool.cjs');

const cloudDir = path.resolve(__dirname, '..');

// ── Inventory of server.js in this mode: every global middleware and every method + route, in mounting order,
// with the handler names of each route ('?' = anonymous). Each route has its section of the contract (§2, §8) or
// `fuera` (no account). Mode: JSON, no PG, catalog not mounted, staged email change not installed (needs PG).
const INVENTORY = [
  'GET /healthz :: ?', 'GET /readyz :: ?',
  'use ?', 'use requestMiddleware', 'use ?', 'use ?', 'use ?', 'use ?', 'use ?',
  'POST /auth/signup/verify :: requireWebHeader,?,?,?,decorateSessionResponse,middleware,signupJson,?,signupJsonError',
  'POST /auth/signup/resend :: requireWebHeader,?,?,?,middleware,signupJson,?,signupJsonError',
  'POST /auth/signup/status :: requireWebHeader,?,?,?,decorateSessionResponse,signupJson,?,signupJsonError',
  'POST /auth/email/verification/request :: ?,?,?,guardedJson,?',
  'POST /auth/email/verification/confirm :: ?,?,?,guardedJson,?',
  'POST /auth/password/reset/request :: ?,?,?,guardedJson,?',
  'POST /auth/password/reset/complete :: ?,?,?,guardedJson,?',
  'POST /auth/reauth :: ?,?,?,guardedJson,?',
  'POST /auth/mfa/recovery/regenerate :: ?,?,?,guardedJson,regenerateRecovery',
  'POST /auth/security/notifications :: ?,?,?,guardedJson,?',
  'POST /auth/lifecycle/status :: ?,?,?,guardedJson,?',
  'POST /auth/account/export :: ?,?,?,guardedJson,?',
  'POST /auth/account/delete :: ?,?,?,decorateSessionResponse,revokeAuthOnSuccessResponse,revokeBeforeMutation,guardedJson,?',
  'POST /auth/sessions :: ?,?,?,?',
  'POST /auth/sessions/revoke :: ?,?,?,guardedJson,?',
  'POST /auth/sessions/revoke-all :: ?,?,?,?',
  'POST /webhooks/polar :: rawParser,polarWebhook,polarRawBodyError',
  'use guardedJson', 'use guardedJson', 'use router',
  'POST /events/ticket :: installationOwner,issueTicket', 'GET /events :: open',
  'GET /auth/health :: ?', 'GET /plans/catalog :: ?', 'GET /plans/me :: ?',
  'POST /billing/checkout :: create', 'GET /billing/checkout/:requestId :: get',
  'GET /billing/portal/availability :: availability', 'POST /billing/portal :: create', 'POST /image/fetch :: ?',
  'POST /auth/register :: requireWebHeader,?,?,?,?,decorateSessionResponse,registrationGate,guardRegisterInstallation,middleware,?',
  'POST /auth/login :: requireWebHeader,?,emailOnlyLogin,?,?,loginRecoveryMiddleware,?,decorateSessionResponse,guardLoginInstallation,middleware,?',
  'POST /auth/session :: requireWebHeader,?,?,?,?,decorateSessionResponse,guardSessionRebind,?',
  'POST /auth/account :: ?,?,?,?,decorateSessionResponse,?',
  'POST /auth/email/change :: ?,?,?,?,blockLegacyEmailChange,decorateSessionResponse,?',
  'POST /auth/password/change :: requireWebHeader,?,?,?,?,protectPasswordChange,decorateSessionResponse,revokeAuthOnSuccessResponse,revokeBeforeMutation,middleware,?',
  'POST /auth/mfa/setup :: ?,?,?,decorateSessionResponse,?',
  'POST /auth/mfa/enable :: ?,?,?,?,decorateSessionResponse,?',
  'POST /auth/mfa/disable :: ?,?,?,mfaDisableRecoveryMiddleware,?,decorateSessionResponse,?',
  'POST /auth/oauth/start :: start,?,decorateOAuthStart,?,?,protectProviderLink,start,decorateSessionResponse,guardOAuthStart,?',
  'GET /auth/oauth/:provider/callback :: callback,oauthCallbackContext,sanitizeOAuthHtml,callback,oauthCallback',
  'POST /auth/oauth/poll :: poll,?,?,?,poll,decorateSessionResponse,guardOAuthPoll,?',
  'POST /auth/oauth/disconnect :: ?,?,?,?,protectProviderUnlink,decorateSessionResponse,disconnectProvider,?',
  'POST /auth/logout :: ?,?,?,decorateSessionResponse,logoutSession,?',
  'POST /telegram/connect/start :: installationOwner,?', 'GET /telegram/connect/status :: installationOwner,?',
  'POST /telegram/disconnect :: installationOwner,?', 'GET /transport/status :: ?',
  'use ?',
];
const SECTION = {
  '§2.1': ['/auth/register', '/auth/signup/verify', '/auth/signup/resend', '/auth/signup/status', '/auth/login', '/auth/session',
    '/auth/account', '/auth/lifecycle/status', '/auth/security/notifications', '/auth/sessions', '/auth/sessions/revoke',
    '/auth/sessions/revoke-all', '/auth/logout', '/telegram/disconnect', '/telegram/connect/status', '/telegram/connect/start',
    '/events/ticket', '/events', '/billing/portal', '/billing/portal/availability', '/billing/checkout', '/billing/checkout/:requestId',
    '/plans/catalog', '/plans/me', '/image/fetch'],
  '§2.2': ['/auth/password/change', '/auth/password/reset/request', '/auth/password/reset/complete', '/auth/email/verification/request',
    '/auth/email/verification/confirm', '/auth/email/change', '/auth/reauth', '/auth/mfa/setup', '/auth/mfa/enable', '/auth/mfa/disable',
    '/auth/mfa/recovery/regenerate'],
  '§2.3': ['/auth/oauth/start', '/auth/oauth/:provider/callback', '/auth/oauth/poll', '/auth/oauth/disconnect'],
  '§2.4': ['/auth/account/export', '/auth/account/delete'],
  fuera: ['/healthz', '/readyz', '/webhooks/polar', '/auth/health', '/transport/status'],
};

function inventoryOf(app) {
  const out = [];
  for (const layer of app.router.stack) {
    if (!layer.route) { out.push(`use ${layer.handle.name || '?'}`); continue; }
    const names = layer.route.stack.map(entry => entry.handle.name || '?').join(',');
    for (const method of Object.keys(layer.route.methods)) out.push(`${method.toUpperCase()} ${layer.route.path} :: ${names}`);
  }
  return out;
}

// RFC 6238, as the golden of identity (tests/identity-golden-postgres.integration.cjs).
function totp(secret, offset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map(char => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const hash = crypto.createHmac('sha1', key).update(counter).digest();
  return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const body = response => JSON.parse(response.data);
const disconnects = [];

test('server.js: inventory, guard order, H3/H5, X and quota order (current behavior)', { timeout: 150_000 }, async () => {
  let restore = () => {};
  try {
    await withCloud(async (app, send) => {
      // ── Inventory and order (§2.5). A new route, a route without section or another order fails here.
      const inventory = inventoryOf(app);
      assert.deepEqual(inventory, INVENTORY, 'P10 INVIERTE (§2.5, §10.3): composición y orden de guardas');
      const classified = new Map(Object.entries(SECTION).flatMap(([section, paths]) => paths.map(p => [p, section])));
      for (const entry of inventory.filter(line => !line.startsWith('use '))) {
        const routePath = entry.split(' ')[1];
        assert.ok(classified.has(routePath), `ruta sin clasificar: ${entry}`);
      }
      // §8: no old transport routes in the composition; §3.3: no HTTP issuer of direct_capabilities.
      assert.equal(inventory.some(line => /^\w+ \/transport\/(session|operation)\//.test(line)), false);

      // ── §5.4: an X token already expired is neither refreshed nor synchronized by login, session or account.
      const loginBody = { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId };
      const login = await send('POST', '/auth/login', { body: loginBody });
      assert.equal(login.status, 200, login.data);
      const token = body(login).token;
      assert.ok(token);
      const bearer = { authorization: `Bearer ${token}` };
      assert.equal((await send('POST', '/auth/session', { headers: bearer, body: { beatgalerUserId: account.beatgalerUserId } })).status, 200);
      const accountView = await send('POST', '/auth/account', { headers: bearer, body: {} });
      assert.equal(accountView.status, 200, accountView.data);
      assert.deepEqual(body(accountView).user.providers.x, { connected: true, username: 'composition', name: null });
      assert.deepEqual(attempts.filter(item => item.host !== '127.0.0.1'), [], '§5.4: 0 red hacia X');

      // ── H5 (§6 X134, D-D): setup + enable REPLACE an active MFA without the previous code.
      const first = body(await send('POST', '/auth/mfa/setup', { headers: bearer, body: {} })).secret;
      const enabled = await send('POST', '/auth/mfa/enable', { headers: bearer, body: { code: totp(first) } });
      assert.equal(enabled.status, 200, enabled.data);
      assert.equal(body(enabled).recovery_codes.length, 8);
      const again = await send('POST', '/auth/mfa/setup', { headers: bearer, body: {} });
      assert.equal(again.status, 200, 'P10 INVIERTE (D-D, §2.2 mfa/setup): con MFA activo pasa a 409');
      const second = body(again).secret;
      const replaced = await send('POST', '/auth/mfa/enable', { headers: bearer, body: { code: totp(second) } });
      assert.equal(replaced.status, 200, 'P10 INVIERTE (§6 X134, §2.2 mfa/enable): 400/409 y el factor no cambia');
      const oldFactor = await send('POST', '/auth/mfa/disable', { headers: bearer, body: { code: totp(first) } });
      assert.equal(oldFactor.status, 400, 'H5: el factor anterior ya no vale');

      // ── H3 (§2.3 oauth/disconnect): the reauthentication guard denies before any disconnect.
      const unlink = await send('POST', '/auth/oauth/disconnect', { headers: bearer, body: { provider: 'google' } });
      assert.equal(unlink.status, 401, unlink.data);
      assert.deepEqual(disconnects, [], 'H3: 0 efectos antes del permiso');

      // ── Session and CSRF precede the parser (§2.5, §13.2).
      const web = { 'x-beatgaler-client': 'web' };
      const webLogin = await send('POST', '/auth/login', { headers: web, body: { ...loginBody, mfaCode: totp(second) } });
      assert.equal(webLogin.status, 200, webLogin.data);
      const cookie = webLogin.headers['set-cookie'].map(value => value.split(';', 1)[0]).join('; ');
      const big = { pad: 'x'.repeat(300 * 1024) };
      const csrf = await send('POST', '/auth/password/change', { headers: { ...web, cookie, 'x-beatgaler-csrf': 'wrong' }, body: big });
      assert.equal(csrf.status, 403);
      assert.equal(body(csrf).code, 'CSRF_REQUIRED');
      const dead = await send('POST', '/auth/password/change', {
        headers: { ...web, cookie: cookie.replace(/=[^;]+/, '=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), 'x-beatgaler-csrf': 'wrong' }, body: big });
      assert.equal(dead.status, 401, dead.data);

      // ── Memory quota of /auth/login (ipMax = 4; 3 requests already counted). The parser runs BEFORE the quota.
      const malformed = await send('POST', '/auth/login', { body: 'not-an-object' });
      assert.deepEqual([malformed.status, body(malformed).error], [400, 'Malformed JSON body.']);
      const badSession = await send('POST', '/auth/password/change', { headers: { authorization: 'Bearer unknown' }, body: 'x' });
      assert.equal(badSession.status, 401);
      const wrong = { ...loginBody, password: 'wrong-password' };
      const counted = [];
      for (let i = 0; i < 3; i += 1) counted.push((await send('POST', '/auth/login', { body: wrong })).status);
      assert.deepEqual(counted, [401, 429, 429], 'P10 INVIERTE (§2.5): el rechazo del parser y la sesión inválida cargan la cuota IP una vez');
      const exhaustedMalformed = await send('POST', '/auth/login', { body: 'not-an-object' });
      // §2.5 fila 1 ya invertida por el puente de main (X139, rejectInvalidBody): IP agotada + cuerpo inválido → 429.
      assert.equal(exhaustedMalformed.status, 429, 'X139: IP agotada + cuerpo inválido → 429');
      const exhaustedSession = await send('POST', '/auth/password/change', { headers: { authorization: 'Bearer unknown' }, body: {} });
      assert.equal(exhaustedSession.status, 401, 'P10 INVIERTE (§13.2): IP agotada + sesión inválida → 429');
      const limited = await send('POST', '/auth/login', { body: wrong });
      assert.deepEqual([limited.status, limited.headers['retry-after']], [429, '60']);
    }, {
      prepare() {
        Object.assign(process.env, { BEATGALER_AUTH_RATE_IP_MAX: '4', BEATGALER_AUTH_FAILURE_DELAY_MS: '0',
          // X configured (fixture values): an old sync would try to refresh the expired token against api.x.com.
          BEATGALER_OAUTH_PUBLIC_BASE: 'https://oauth.example.test', X_CLIENT_ID: 'fixture-x', X_CLIENT_SECRET: 'fixture-x-secret' });
        const hardening = require('../auth-public-registration-hardening');
        const install = hardening.installAuthPublicRegistrationHardening;
        // Double of the PostgreSQL authority: records the effect that prepareDisconnect commits today.
        // `usablePassword` reads the verification from PostgreSQL: a double of that read, without verification.
        const verification = createEmailVerificationFakePool([{ id: account.id, email: account.email }]);
        // The login of the hardening also asks PostgreSQL who owns the email: the same account.
        const emailPool = { query: (sql, params) => (/^SELECT id FROM users WHERE lower\(email\)=lower\(\$1\)/.test(sql)
          ? Promise.resolve({ rows: [{ id: account.id }], rowCount: 1 }) : verification.query(sql, params)) };
        const authority = { async prepareDisconnect(input) { disconnects.push({ provider: input.provider, userId: input.userId }); } };
        hardening.installAuthPublicRegistrationHardening = (ctx, options) =>
          install(ctx, { ...options, getProviderIdentityAuthority: () => authority, getAuthPool: () => emailPool });
        restore = () => { hardening.installAuthPublicRegistrationHardening = install; };
      },
      restoreState(stateDir) {
        const file = path.join(stateDir, 'accounts-data.json');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        data.users[0].providers = {
          google: { id: 'google-fixture', email: account.email },
          x: { id: 'x-fixture', username: 'composition', accessToken: 'x-access', refreshToken: 'x-refresh', tokenExpiresAt: 1 },
        };
        fs.writeFileSync(file, JSON.stringify(data));
      },
    });
  } finally {
    restore();
  }
});

// ── H1–H11: where each one is characterized (SÍ here, PG in the integration file) or why it is not (NO).
// A NO never counts as a PASS: it stays for P4/P9-B/P10 with PG (contract §1.4, §4, §10.3).
const H = {
  H1: 'PG: account-e5-characterization.integration.cjs (barrera en la revocación del reset)',
  H2: 'PG: account-e5-characterization.integration.cjs (dos resets con guardados)',
  H3: 'SÍ: server.js con doble de la autoridad; sin desconexión antes del permiso',
  H4: 'PG: account-e5-characterization.integration.cjs (callback y poll ligados al navegador)',
  H5: 'SÍ: server.js, setup + enable sustituyen el MFA activo',
  H6: 'PG: account-e5-characterization.integration.cjs (barrera en la KDF del cambio)',
  H7: 'PG: account-e5-characterization.integration.cjs (cuenta solo Google con reset)',
  H8: 'NO: alta y cambio de email concurrentes; el cambio por etapas y la activación no tienen pausa entre la comprobación y el delta sin dobles del producto (P4/P9-B)',
  H9: 'NO: activación antigua frente a alta reabierta; sin pausa tras la comprobación inicial de la activación (P4/P9-B)',
  H10: 'NO: verificación recreada por el worker del cambio de email; necesita el worker de avisos con PG y su reloj (P4/P10)',
  H11: 'NO: es de la Web, sin comportamiento del Cloud que observar; solo consta en REPORTES/X80C-E5-P1-inventario.md (lectura, no protege)',
};

test('H1–H11: each one is characterized here or declared out of reach', () => {
  assert.deepEqual(Object.keys(H), Array.from({ length: 11 }, (_, i) => `H${i + 1}`));
  for (const [name, state] of Object.entries(H)) assert.match(state, /^(SÍ|NO|PG): .{10,}/, name);
});
