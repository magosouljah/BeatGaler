'use strict';

// El server.js real con barreras. Antes de cada paso lento y de cada COMMIT de sesión o de proveedor, pregunta al proceso
// de la prueba, que responde cuando decide continuar. Así el orden entre procesos no depende de esperas fijas.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const diagnostics = require('node:diagnostics_channel');
const http = require('node:http');
const { Client, Pool } = require('pg');

Object.assign(process.env, {
  BEATGALER_PENDING_SIGNUP_ENABLED: '1',
  BEATGALER_SIGNUP_PEPPER: 'identity-installations-fixture-pepper',
  BEATGALER_PUBLIC_REGISTRATION: '1',
  BEATGALER_OAUTH_PUBLIC_BASE: 'http://127.0.0.1',
  GOOGLE_CLIENT_ID: 'fixture-google-client',
  GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
  X_CLIENT_ID: 'fixture-x-client',
  BEATGALER_AUTH_FAILURE_DELAY_MS: '0',
});
for (const name of ['RATE_IP', 'RATE_ACCOUNT', 'RATE_TENANT', 'DURABLE_IP', 'DURABLE_TARGET', 'LOGIN_IP', 'LOGIN_TARGET', 'SEND_IP',
  'SEND_TARGET', 'OAUTH_IP', 'OAUTH_ACCOUNT']) process.env[`BEATGALER_AUTH_${name}_MAX`] = '10000';

const argument = name => process.argv.find(arg => arg.startsWith(`--${name}=`)).slice(name.length + 3);
const barrierPort = Number(argument('barrier'));
let chatNumber = Number(argument('chat-base'));

function barrier(name) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: barrierPort, path: `/${encodeURIComponent(name)}`, agent: false }, res => {
      let answer = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { answer += chunk; });
      res.on('end', () => resolve(answer));
      res.on('error', reject);
    }).on('error', reject);
  });
}

const storage = require('../../master-storage');
storage.masterStorageReady = () => true;
storage.createPrivateUserStorageGroup = async ({ accountId }) => {
  if (await barrier(`telegram:${accountId}`) === 'fail') throw new Error('fixture: Telegram failed');
  return { botApiChatId: -(++chatNumber), title: `Vault [BG:${accountId}]` };
};

const kdf = require('../../password-kdf');
const { verifyPasswordCredential } = kdf;
kdf.verifyPasswordCredential = async (password, user) => {
  const verified = await verifyPasswordCredential(password, user);
  await barrier(`kdf:${user.id}`);
  return verified;
};

// La preparación de X es una sola transacción sin esperas externas: no se puede detener a mitad sin retener su cliente.
// Se puede detener antes (`x-profile`) y justo después (`x-prepared`), antes de que siga el núcleo.
const providers = require('../../provider-identity-authority');
const { createProviderIdentityAuthority } = providers;
providers.createProviderIdentityAuthority = options => {
  const authority = createProviderIdentityAuthority(options);
  return {
    ...authority,
    async prepare(input) {
      const result = await authority.prepare(input);
      if (input.provider === 'x') await barrier(`x-prepared:${input.identity.id}`);
      return result;
    },
  };
};

globalThis.fetch = async (input, init) => {
  if (String(input).startsWith('https://api.x.com/2/users/me')) {
    const id = init.headers.Authorization.slice('Bearer '.length);
    await barrier(`x-profile:${id}`);
    return Response.json({ data: { id, username: `x${createHash('sha256').update(id).digest('hex').slice(0, 12)}`, name: id } });
  }
  if (['https://oauth2.googleapis.com/token', 'https://api.x.com/2/oauth2/token'].includes(String(input))) {
    const code = new URLSearchParams(init.body).get('code');
    await barrier(`provider:${code}`);
    return Response.json({ access_token: code, expires_in: 7200 });
  }
  assert.equal(String(input), 'https://openidconnect.googleapis.com/v1/userinfo');
  const sub = init.headers.Authorization.slice('Bearer '.length);
  return Response.json({ sub, email: `${sub}@oauth.example.test`, email_verified: true, name: sub });
};

// Los COMMIT que crean o borran una sesión, y los que guardan un proveedor. La prueba puede perder el acuse, con el
// COMMIT aplicado o sin enviarlo.
const { query } = Client.prototype;
Client.prototype.query = function barrierQuery(input, ...rest) {
  const text = String(typeof input === 'string' ? input : input?.text ?? '');
  if (text.startsWith('BEGIN')) this.watchedChange = null;
  if (text.startsWith('INSERT INTO auth_sessions')) this.watchedChange = 'issue';
  if (text.startsWith('DELETE FROM auth_sessions WHERE user_id = $1')) this.watchedChange = 'logout';
  if (text.startsWith('INSERT INTO provider_identities')) this.watchedChange = 'provider';
  if (text !== 'COMMIT' || !this.watchedChange) return query.call(this, input, ...rest);
  const name = `commit:${this.watchedChange}`;
  this.watchedChange = null;
  const lost = () => Object.assign(new Error('fixture: lost COMMIT acknowledgement'), { code: 'ECONNRESET' });
  return (async () => {
    const answer = await barrier(name);
    if (answer === 'lost-unapplied') throw lost();
    const result = await query.call(this, input, ...rest);
    if (answer === 'lost-applied') throw lost();
    return result;
  })();
};

const pools = new Set();
const { connect } = Pool.prototype;
Pool.prototype.connect = function trackedConnect(...args) {
  pools.add(this);
  return connect.apply(this, args);
};
let abandoned = 0;
diagnostics.subscribe('http.server.request.start', ({ response }) => {
  response.once('close', () => { if (!response.writableFinished) abandoned += 1; });
});
// `borrowed`: clientes del pool principal que alguien tiene. `abandoned`: respuestas cuya conexión se cerró a mitad.
process.on('message', message => {
  if (!message?.stats) return;
  const [pool] = [...pools].filter(({ options }) => options.application_name === 'beatgaler-cloud');
  process.send({ borrowed: pool.totalCount - pool.idleCount, waiting: pool.waitingCount, max: pool.options.max, abandoned });
});

require('./accounts-postgres.worker.cjs');
