'use strict';

// El server.js real con barreras. Antes de cada paso lento y de cada COMMIT de sesión, pregunta al proceso de la prueba,
// que responde cuando decide continuar. Así el orden entre procesos no depende de esperas fijas.
const assert = require('node:assert/strict');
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
  await barrier(`telegram:${accountId}`);
  return { botApiChatId: -(++chatNumber), title: `Vault [BG:${accountId}]` };
};

const kdf = require('../../password-kdf');
const { verifyPasswordCredential } = kdf;
kdf.verifyPasswordCredential = async (password, user) => {
  const verified = await verifyPasswordCredential(password, user);
  await barrier(`kdf:${user.id}`);
  return verified;
};

globalThis.fetch = async (input, init) => {
  if (String(input) === 'https://oauth2.googleapis.com/token') {
    const code = new URLSearchParams(init.body).get('code');
    await barrier(`provider:${code}`);
    return Response.json({ access_token: code, expires_in: 7200 });
  }
  assert.equal(String(input), 'https://openidconnect.googleapis.com/v1/userinfo');
  const sub = init.headers.Authorization.slice('Bearer '.length);
  return Response.json({ sub, email: `${sub}@oauth.example.test`, email_verified: true, name: sub });
};

// Los COMMIT que crean o borran una sesión. La prueba puede perder el acuse, con el COMMIT aplicado o sin enviarlo.
const { query } = Client.prototype;
Client.prototype.query = function barrierQuery(input, ...rest) {
  const text = String(typeof input === 'string' ? input : input?.text ?? '');
  if (text.startsWith('BEGIN')) this.sessionChange = null;
  if (text.startsWith('INSERT INTO auth_sessions')) this.sessionChange = 'issue';
  if (text.startsWith('DELETE FROM auth_sessions WHERE user_id = $1')) this.sessionChange = 'logout';
  if (text !== 'COMMIT' || !this.sessionChange) return query.call(this, input, ...rest);
  const name = `commit:${this.sessionChange}`;
  this.sessionChange = null;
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
