'use strict';

// El server.js real con barreras. Antes de cada paso lento y de cada COMMIT de sesión o de proveedor, pregunta al proceso
// de la prueba, que responde cuando decide continuar. Así el orden entre procesos no depende de esperas fijas.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const diagnostics = require('node:diagnostics_channel');
const http = require('node:http');
const { Client, DatabaseError, Pool } = require('pg');
const { createMasterDouble } = require('./master-double.cjs');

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

// MASTER, en este orden: antes de buscar (`search`), con la búsqueda vacía (`searched`), autorizado pero sin enviar
// (`authorized`), con el único envío (`telegram`) y con el grupo creado, antes de que llegue su respuesta (`created`). Sin
// autorización, `sealed`. La prueba puede detener cada paso y hacer fallar la búsqueda, el envío y la respuesta. Una caída
// se provoca deteniendo el proceso en uno de ellos. FIXTURE_CALLBACK_MS acorta el plazo de la autorización.
const callbackMs = process.env.FIXTURE_CALLBACK_MS ? Number(process.env.FIXTURE_CALLBACK_MS) : undefined;
const failWith = (answer, creationOutcome) => {
  if (answer !== 'go') throw Object.assign(new Error('fixture: Telegram failed'), { creationOutcome });
};
// Entradas a `cancel`, contadas antes de que pida un cliente. Se cambia antes de que nadie importe el módulo.
let cancels = 0;
const vaultModule = require('../../identity-vaults');
const { createIdentityVaults } = vaultModule;
vaultModule.createIdentityVaults = options => {
  const api = createIdentityVaults(options);
  return { ...api, cancel(input) { cancels += 1; return api.cancel(input); } };
};

const storage = require('../../master-storage');
storage.masterStorageReady = () => true;
const createGroup = createMasterDouble({
  callbackMs,
  async search(accountId) {
    failWith(await barrier(`search:${accountId}`), 'not_sent');
    const chat = await barrier(`found:${accountId}`);
    if (chat) return { botApiChatId: Number(chat), title: `Vault [BG:${accountId}]` };
    await barrier(`searched:${accountId}`);
    return null;
  },
  sealed: accountId => barrier(`sealed:${accountId}`),
  async send(accountId) {
    await barrier(`authorized:${accountId}`);
    const answer = await barrier(`telegram:${accountId}`);
    failWith(answer, { rejected: 'definitive_rejection', 'not-sent': 'not_sent' }[answer] ?? 'uncertain');
    const botApiChatId = Number(`-1001${++chatNumber}`);
    failWith(await barrier(`created:${accountId}:${botApiChatId}`), 'uncertain');
    return { botApiChatId, title: `Vault [BG:${accountId}]` };
  },
});
// `master-ended` sale cuando quien llamó a MASTER ya ha podido reaccionar a su resultado.
storage.createPrivateUserStorageGroup = async input => {
  try {
    return await createGroup(input);
  } finally {
    setImmediate(() => { barrier(`master-ended:${input.accountId}`).catch(() => {}); });
  }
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

// Los COMMIT que crean o borran una sesión, los que guardan un proveedor y los de cada comando del vault. La prueba puede
// perder el acuse, con el COMMIT aplicado o sin enviarlo.
// `activations`: por alta, todo lo que pide el cliente de su cerrojo en el último préstamo: cada sentencia y cada intento de
// liberarlo. Se anota al pedirlo, antes de cualquier espera. No se borra al liberar ni al reintentar: termina cuando el pool
// vuelve a prestar ese cliente, y uno descartado no se presta más.
const activations = {};
const renewalLocks = {};
const activationSteps = [
  [/^BEGIN/, 'BEGIN'], [/^SELECT set_config/, 'timeouts'], [/^COMMIT$/, 'COMMIT'], [/^ROLLBACK$/, 'ROLLBACK'],
  [/^SELECT 1 FROM account_installations/, 'renew lock'], [/^UPDATE account_installations/, 'renew'],
  [/^SELECT state,external_ref FROM auth_provisioning_ledger/, 'ledger read'],
  [/^(?:INSERT INTO|UPDATE) auth_provisioning_ledger/, 'ledger'],
  [/^UPDATE pending_signups/, 'state'], [/^DELETE FROM account_installations/, 'release reservation'], [/pg_advisory_unlock/, 'unlock'],
];
const rejected = code => Object.assign(new DatabaseError('fixture: rejected', 10, 'error'), { severity: 'ERROR', code });
const { query } = Client.prototype;
Client.prototype.query = function barrierQuery(input, ...rest) {
  const text = String(typeof input === 'string' ? input : input?.text ?? '');
  const values = input?.values ?? rest[0];
  const key = String(values?.[0]);
  if (this.loan && text.includes('pg_advisory_lock(') && key.startsWith('signup-activation:')) {
    activations[key.slice('signup-activation:'.length)] = this.loan.steps = [];
  }
  const renews = text.startsWith('SELECT 1 FROM account_installations');
  const activating = this.loan?.steps;
  activating?.push(activationSteps.find(([pattern]) => pattern.test(text.trim()))?.[1] ?? text.replace(/\s+/g, ' ').trim().slice(0, 60));
  if (text.startsWith('BEGIN')) this.watchedChange = null;
  if (text.startsWith('INSERT INTO auth_sessions')) this.watchedChange = 'issue';
  if (text.startsWith('DELETE FROM auth_sessions WHERE user_id = $1')) this.watchedChange = 'logout';
  if (text.startsWith('INSERT INTO provider_identities')) this.watchedChange = 'provider';
  if (text.startsWith('INSERT INTO vault_creations')) this.watchedChange = 'begin';
  if (text.startsWith('INSERT INTO vaults')) this.watchedChange = 'assign';
  if (text.startsWith('DELETE FROM vault_creations')) this.watchedChange = 'cancel';
  // La primera sentencia de una renovación, ya dentro de su transacción y antes de bloquear la fila.
  // La prueba puede rechazarla con 40P01, o con otro error cuyo ROLLBACK tampoco llega.
  if (renews) {
    if (activating) this.watchedChange = 'renew';
    const loan = this.loan;
    // El intento ya se anotó en activations. La entrega al driver y el fin se observan por separado.
    const observation = { sent: false, finished: false };
    if (activating) (renewalLocks[key] ??= []).push(observation);
    return barrier(`renew-lock:${key}`).then(answer => {
      this.loseRollback = answer === 'lost-rollback';
      if (this.loseRollback) throw rejected('55P03');
      if (answer === 'deadlock') throw rejected('40P01');
      if (loan?.discarded) throw Object.assign(new Error('fixture: renewal connection discarded'), { code: 'ECONNRESET' });
      observation.sent = true;
      return query.call(this, input, ...rest);
    }).finally(() => { observation.finished = true; });
  }
  if (text === 'ROLLBACK' && this.loseRollback) return Promise.reject(Object.assign(new Error('fixture: lost ROLLBACK'), { code: 'ECONNRESET' }));
  if (text !== 'COMMIT' || !this.watchedChange) return query.call(this, input, ...rest);
  const name = `commit:${this.watchedChange}`;
  this.watchedChange = null;
  const lost = () => Object.assign(new Error('fixture: lost COMMIT acknowledgement'), { code: 'ECONNRESET' });
  return (async () => {
    const answer = await barrier(name);
    if (answer === 'rejected') throw rejected('23514');
    if (answer === 'lost-unapplied') throw lost();
    const result = await query.call(this, input, ...rest);
    if (answer === 'lost-applied') throw lost();
    return result;
  })();
};

const pools = new Set();
const { connect } = Pool.prototype;
Pool.prototype.connect = function trackedConnect(...args) {
  if (!pools.has(this)) {
    this.on('acquire', client => { client.loan = { steps: null }; });
  }
  pools.add(this);
  const connected = connect.apply(this, args);
  if (args.length > 0) return connected;
  // El pool rechaza el segundo `release` sin avisar, así que se anota cada intento, en su préstamo.
  return connected.then(client => {
    const { loan, release } = client;
    client.release = (...input) => {
      if (input[0]) loan.discarded = true;
      loan.steps?.push(input[0] ? 'discarded' : 'released');
      return release(...input);
    };
    return client;
  });
};
// Lo último que hace quien busca su vault en PostgreSQL antes de decidir si se une a una creación en curso.
const poolQuery = Pool.prototype.query;
Pool.prototype.query = function observedQuery(...args) {
  const result = poolQuery.apply(this, args);
  if (!/^SELECT v\.telegram_chat_id[^]* FROM vaults AS v WHERE/.test(String(args[0]))) return result;
  return result.then(async value => { await barrier(`vault-read:${args[1][0]}`); return value; });
};
let abandoned = 0;
diagnostics.subscribe('http.server.request.start', ({ response }) => {
  response.once('close', () => { if (!response.writableFinished) abandoned += 1; });
});
// `borrowed`: clientes del pool principal que alguien tiene. `abandoned`: respuestas cuya conexión se cerró a mitad.
// `cancels`: entradas a `cancel`. `activations`: lo que ha pedido el cliente de cada alta (arriba).
process.on('message', message => {
  if (!message?.stats) return;
  const [pool] = [...pools].filter(({ options }) => options.application_name === 'beatgaler-cloud');
  process.send({ borrowed: pool.totalCount - pool.idleCount, waiting: pool.waitingCount, max: pool.options.max, abandoned, cancels, activations, renewalLocks });
});

require('./accounts-postgres.worker.cjs');
