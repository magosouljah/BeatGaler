'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const launcher = path.resolve(__dirname, '../../scripts/local-cloud-pg.cjs');
const id = 'bgct-0123456789abcdef';
const password = 'lab-password-must-stay-private';
const dotenv = require.resolve('dotenv');

function fixture(t, { denyWrites = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-local-pg-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(tmp, 'checkout');
  const cloud = path.join(root, 'cloud-server');
  const pg = path.join(cloud, 'node_modules', 'pg');
  const state = path.join(tmp, 'scratch');
  fs.mkdirSync(pg, { recursive: true });
  fs.mkdirSync(state);
  const log = path.join(tmp, 'db-writes');

  fs.writeFileSync(path.join(pg, 'index.js'), `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const write = sql => fs.appendFileSync(${JSON.stringify(log)}, sql + '\\n');
    exports.Client = class {
      constructor(config) {
        this.lab = config;
        if (!${denyWrites}) {
          assert.ok(['127.0.0.1', '::1'].includes(config.host));
          assert.equal(config.port, 55432);
          assert.equal(config.database, 'postgres');
          assert.equal(config.password, ${JSON.stringify(password)});
        }
      }
      async connect() {}
      async end() {}
      async query(sql) {
        if (sql.startsWith('SELECT to_regclass')) return { rows: [{ t: this.lab.user !== 'missing' }] };
        if (sql.startsWith('SELECT instance_id')) {
          const expected = { instance_id: ${JSON.stringify(id)} };
          const wrong = { instance_id: 'bgct-other-0123456789012345' };
          return { rows: this.lab.user === 'wrong' ? [wrong] :
            this.lab.user === 'duplicate' ? [expected, expected] : [expected] };
        }
        write(sql);
        if (${denyWrites}) throw new Error('escritura inesperada');
      }
    };
    exports.Pool = class {
      async query(sql, [snapshot]) {
        assert.match(snapshot, /^[a-f0-9]{64}$/);
        write(sql);
      }
      async end() {}
    };
  `);
  fs.writeFileSync(path.join(cloud, 'postgres-runtime-config.js'), 'exports.createPostgresPool = Pool => new Pool()');
  fs.writeFileSync(path.join(cloud, 'postgres-migrations.js'), `
    exports.applyMigrations = async () => require('node:fs').appendFileSync(${JSON.stringify(log)}, 'migrations\\n');
  `);
  fs.writeFileSync(path.join(cloud, 'runtime-operability.js'), 'exports.listenWithRuntime = (app, ctx, ...args) => app.listen(...args)');
  fs.writeFileSync(path.join(cloud, 'server.js'), `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const http = require('node:http');
    const path = require('node:path');
    const env = process.env;
    const actualRead = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      assert.ok(!path.basename(String(file)).startsWith('.env'), 'dotenv intentó leer un archivo');
      return actualRead(file, ...args);
    };
    assert.deepEqual(require(${JSON.stringify(dotenv)}).config({ path: path.join(process.cwd(), '.env') }), { parsed: {} });
    const db = new URL(env.DATABASE_URL);
    assert.match(db.pathname, /^\\/bgct_[a-f0-9]{24}$/);
    if (db.hostname === '[::1]') assert.equal(db.searchParams.get('host'), '::1');
    assert.equal(env.UNRELATED_PARENT_SETTING, undefined);
    assert.equal(env.BEATGALER_PUBLIC_REGISTRATION, '0');
    assert.equal(env.BEATGALER_PENDING_SIGNUP_ENABLED, '0');
    assert.equal(env.BEATGALER_DIRECT_TRANSPORT, 'false');
    assert.equal(env.AWS_EC2_METADATA_DISABLED, 'true');
    assert.equal(env.BEATGALER_STATE_DIR, process.cwd());
    console.log(env.DATABASE_URL);
    console.error(env.BEATGALER_SECRET_ENVELOPE_KEY_B64);
    (async () => {
      await assert.rejects(fetch('http://192.0.2.1:9'), { code: 'CATALOG_NET_BLOCKED' });
      const server = require('./runtime-operability')
        .listenWithRuntime(http.createServer((req, res) => res.end('local Cloud')), null, env.PORT, '0.0.0.0');
      server.once('listening', () => assert.equal(server.address().address, '127.0.0.1'));
      process.once('SIGTERM', () => { server.close(); server.closeAllConnections(); });
    })().catch(() => { process.exitCode = 1; });
  `);

  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    BEATGALER_CLOUD_TEST_INSTANCE_ID: id,
    BEATGALER_CLOUD_TEST_ADMIN_URL: `postgres://lab:${password}@127.0.0.1:55432/postgres`,
  };
  const args = extra => ['-e', `
    if (process.channel) {
      process.once('message', () => process.emit('SIGTERM'));
      process.channel.unref();
    }
    require(${JSON.stringify(launcher)}).main(process.argv.slice(1), { root: ${JSON.stringify(root)} });
  `,
    '--', '--state-parent', state, ...extra];
  return { root, state, log, env, args };
}

function refused(t, { url, env, stateParent, message }) {
  const f = fixture(t, { denyWrites: true });
  const args = f.args([]);
  if (stateParent) args[args.length - 1] = stateParent(f);
  const result = spawnSync(process.execPath, args, {
    env: { ...f.env, ...(url && { BEATGALER_CLOUD_TEST_ADMIN_URL: url.replace('PASSWORD', password) }), ...env },
    encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(fs.existsSync(f.log), false, 'no hubo escritura en la base');
  assert.deepEqual(fs.readdirSync(f.state), [], 'no se creó estado temporal');
  assert.deepEqual(fs.readdirSync(f.root), ['cloud-server'], 'no se escribió en el checkout');
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
  assert.ok(!result.stderr.includes(password));
}

test('rechaza URL no loopback', t => refused(t, {
  url: 'postgres://lab:PASSWORD@example.invalid:55432/postgres', message: /loopback/,
}));
test('rechaza puerto 5432 incluso con CI', t => refused(t, {
  url: 'postgres://lab:PASSWORD@127.0.0.1:5432/postgres', env: { CI: 'true' }, message: /5432/,
}));
test('rechaza URL con destino PG sobrescrito', t => refused(t, {
  url: 'postgres://lab:PASSWORD@127.0.0.1:55432/postgres?port=5432', message: /sin parámetros/,
}));
test('rechaza instancia sin centinela', t => refused(t, {
  url: 'postgres://missing:PASSWORD@127.0.0.1:55432/postgres', message: /no tiene el centinela/,
}));
test('rechaza centinela distinto', t => refused(t, {
  url: 'postgres://wrong:PASSWORD@127.0.0.1:55432/postgres', message: /no coincide/,
}));
test('rechaza centinela duplicado', t => refused(t, {
  url: 'postgres://duplicate:PASSWORD@127.0.0.1:55432/postgres', message: /no coincide/,
}));
test('rechaza estado dentro del checkout, también por alias', t => refused(t, {
  stateParent: f => {
    const alias = path.join(f.state, '..', 'alias');
    fs.symlinkSync(f.root, alias, 'junction');
    return alias;
  },
  message: /fuera del checkout/,
}));
test('rechaza variable sensible heredada', t => refused(t, {
  env: { GOOGLE_CLIENT_SECRET: 'inherited-secret' }, message: /variable sensible heredada/,
}));
test('rechaza la clave de administración heredada', t => refused(t, {
  env: { BEATGALER_ADMIN_KEY: 'inherited-admin-key' }, message: /variable sensible heredada/,
}));

async function exercise(t, { keep = false, ipv6 = false, port = 0, occupied = false } = {}) {
  const f = fixture(t);
  const env = {
    ...f.env, UNRELATED_PARENT_SETTING: 'discard-me', BEATGALER_PUBLIC_REGISTRATION: '1',
    ...(ipv6 && { BEATGALER_CLOUD_TEST_ADMIN_URL: `postgres://lab:${password}@[::1]:55432/postgres` }),
  };
  const args = f.args(['--port', String(port), ...(keep ? ['--keep'] : [])]);
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  if (!occupied) {
    const cloudPort = await Promise.race([
      closed.then(() => assert.fail(`no llegó a listen: ${stderr}`)),
      new Promise(resolve => child.stdout.on('data', () => {
        const match = /^cloud_port=(\d+)$/m.exec(stdout);
        if (match) resolve(Number(match[1]));
      })),
    ]);
    assert.ok(cloudPort > 0);
    if (port) assert.equal(cloudPort, port);
    const response = await fetch(`http://127.0.0.1:${cloudPort}`, { signal: AbortSignal.timeout(5000) });
    assert.equal(await response.text(), 'local Cloud');
    if (process.platform === 'win32') child.send('stop'); // Windows no entrega SIGTERM al proceso.
    else child.kill('SIGTERM');
  }
  const [exit] = await closed;
  assert.equal(exit, occupied ? 1 : 0, stderr);
  if (occupied) assert.match(stderr, /falló la operación local/);
  else assert.equal(stderr, '');
  assert.ok(!stdout.includes(password) && !stderr.includes(password));
  const lines = stdout.trimEnd().split(/\r?\n/);
  const db = /^pg_database_path=\/(bgct_[a-f0-9]{24})$/.exec(lines[1])?.[1];
  assert.ok(db);
  assert.equal(lines[0], 'pg_port=55432');
  assert.match(lines[2], /^state_dir=/);
  assert.equal(lines.length, occupied ? 3 : 4);
  const stateDir = lines[2].slice('state_dir='.length);
  assert.equal(path.dirname(stateDir), f.state);
  assert.equal(fs.existsSync(stateDir), keep);
  let log = '';
  for await (const chunk of fs.createReadStream(f.log, 'utf8')) log += chunk;
  const writes = log.trim().split('\n');
  assert.equal(writes[0], `CREATE DATABASE "${db}" TEMPLATE template0`);
  assert.equal(writes[1], 'migrations');
  assert.match(writes[2], /^INSERT INTO control_plane_cutovers/);
  assert.deepEqual(writes.slice(3), keep ? [] : [`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`]);
  return db;
}

test('escucha en loopback, usa puertos separados y limpia al terminar', { timeout: 20_000 }, async t => {
  await exercise(t);
});

test('--keep conserva una segunda base aleatoria; acepta PostgreSQL IPv6', { timeout: 20_000 }, async t => {
  assert.notEqual(await exercise(t, { ipv6: true, keep: true }), await exercise(t, { keep: true }));
});

test('puerto HTTP ocupado: arranque cerrado y limpieza', { timeout: 20_000 }, async t => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  await exercise(t, { port: server.address().port, occupied: true });
});
