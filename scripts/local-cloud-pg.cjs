#!/usr/bin/env node
'use strict';

const { fork } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { LabRefusal, adminTarget, requireCloud, verifySentinel, withAdmin } = require('./cloud-test-pg.cjs');

const ROOT = path.resolve(__dirname, '..');
const HELPERS = path.join(ROOT, 'cloud-server', 'tests', 'helpers');
const LOOPBACK = '127.0.0.1';
const { findLocalSecretFiles } = require(path.join(HELPERS, 'local-secret-files.cjs'));
const PRELOADS = ['catalog-net-guard.cjs', 'no-dotenv.cjs', 'pg-port-guard.cjs'];
const PASS = ['PATH', 'SystemRoot', 'WINDIR', 'LANG', 'TZ'];
const LAB_INPUTS = ['BEATGALER_CLOUD_TEST_ADMIN_URL', 'BEATGALER_CLOUD_TEST_INSTANCE_ID'];
const SENSITIVE_PREFIX = /^(?:AWS_|BILLING_|CATALOG_NET_|DATABASE_|DOTENV_|GOOGLE_|MANAGER_BOT_|MASTER_SESSION|NODE_(?!ENV$)|OAUTH_|PG|POLAR_|TELEGRAM_|X_CLIENT_|BEATGALER_(?:STATE_DIR|POSTGRES_|CONTROL_PLANE_|MASTER_|DEPLOYMENT_|SES_))/i;
const SENSITIVE_NAME = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?|KEY|SESSION)(?:_|$)/i;

function options(args, root, env) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { port: { type: 'string', default: '0' }, 'state-parent': { type: 'string' }, keep: { type: 'boolean' } } }));
  } catch { throw new LabRefusal('uso: node scripts/local-cloud-pg.cjs [--port 0..65535] [--state-parent DIR] [--keep]'); }
  const port = Number(values.port);
  if (!/^\d{1,5}$/.test(values.port) || port > 65535) throw new LabRefusal('el puerto HTTP debe estar entre 0 y 65535.');

  if (Object.keys(env).some(key => !LAB_INPUTS.includes(key.toUpperCase()) && (SENSITIVE_PREFIX.test(key) || SENSITIVE_NAME.test(key)))) {
    throw new LabRefusal('hay una variable sensible heredada; usa una consola con entorno limpio.');
  }
  if (findLocalSecretFiles(root).length) throw new LabRefusal('el checkout contiene archivos locales de credenciales o estado.');

  let stateParent;
  try {
    stateParent = fs.realpathSync(values['state-parent'] ?? os.tmpdir());
    if (!fs.statSync(stateParent).isDirectory()) throw new Error();
  } catch { throw new LabRefusal('el directorio padre del estado debe existir.'); }
  const rel = path.relative(fs.realpathSync(root), stateParent);
  if (!rel || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..')) {
    throw new LabRefusal('el estado debe vivir fuera del checkout.');
  }
  return { keep: values.keep, port, stateParent };
}

function labConnection({ url, port }) {
  try {
    return {
      host: url.hostname.replace(/^\[|\]$/g, ''), port,
      user: decodeURIComponent(url.username), database: decodeURIComponent(url.pathname.slice(1)),
      password: decodeURIComponent(url.password) || (() => null),
      ssl: false, connectionTimeoutMillis: 5000, statement_timeout: 30_000, query_timeout: 35_000,
    };
  } catch { throw new LabRefusal('la URL de administración contiene codificación inválida.'); }
}

function cloudEnv(env, target, db, stateDir, port) {
  const databaseUrl = new URL(target.url);
  databaseUrl.pathname = `/${db}`;
  // pg conserva los corchetes de IPv6 al interpretar la autoridad de la URL.
  if (databaseUrl.hostname === '[::1]') databaseUrl.searchParams.set('host', '::1');
  return {
    ...Object.fromEntries(PASS.filter(key => env[key] !== undefined).map(key => [key, env[key]])),
    NODE_ENV: 'development', BEATGALER_DEPLOYMENT_ENV: 'test', PORT: String(port),
    TEMP: stateDir, TMP: stateDir, TMPDIR: stateDir,
    CATALOG_NET_POLICY: 'loopback', BEATGALER_TEST_PG_ALLOW: `${target.url.hostname}:${target.port}`,
    DATABASE_URL: databaseUrl.href, PGPASSFILE: path.join(stateDir, 'no-pgpass'),
    BEATGALER_POSTGRES_ENABLED: 'true', BEATGALER_POSTGRES_SSL_MODE: 'disable',
    BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres',
    BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256: randomBytes(32).toString('hex'),
    BEATGALER_SECRET_ENVELOPE_PROVIDER: 'development',
    BEATGALER_SECRET_ENVELOPE_KEY_B64: randomBytes(32).toString('base64'),
    // La autoridad de cuentas no arranca sin pepper de alta: uno efímero por ejecución, nunca heredado.
    BEATGALER_SIGNUP_PEPPER: randomBytes(32).toString('hex'),
    BEATGALER_STATE_DIR: stateDir,
    BEATGALER_PUBLIC_REGISTRATION: '0', BEATGALER_PENDING_SIGNUP_ENABLED: '0',
    BEATGALER_DIRECT_TRANSPORT: 'false', BEATGALER_DIRECT_REQUIRED: 'false',
    TRANSPORT_BOTS_FILE: path.join(stateDir, 'no-pool.json'),
    TRANSPORT_POOL_STATE: path.join(stateDir, 'pool-state.json'),
    MASTERS_FILE: path.join(stateDir, 'no-masters.json'),
    VAULT_REGISTRY_FILE: path.join(stateDir, 'vaults.json'),
    DIRECT_DIAGNOSTICS_DIR: path.join(stateDir, 'diag'),
    AWS_CONFIG_FILE: path.join(stateDir, 'no-aws-config'),
    AWS_SHARED_CREDENTIALS_FILE: path.join(stateDir, 'no-aws-credentials'),
    AWS_EC2_METADATA_DISABLED: 'true',
  };
}

function probeHttpListener(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      reject(new LabRefusal(`el puerto HTTP ${port} está ocupado.`));
    });
    socket.once('error', error => {
      const unavailable = host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'ENETUNREACH'].includes(error.code);
      if (error.code === 'ECONNREFUSED' || unavailable) resolve();
      else reject(new LabRefusal(`no se pudo comprobar el puerto HTTP ${port}.`));
    });
    socket.setTimeout(1000, () => {
      socket.destroy();
      reject(new LabRefusal(`no se pudo comprobar el puerto HTTP ${port}.`));
    });
  });
}

async function checkHttpPort(port) {
  if (!port) return;
  // Windows puede permitir un bind específico aunque ya haya un listener comodín.
  await probeHttpListener(LOOPBACK, port);
  await probeHttpListener('::1', port);
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', error => {
      reject(new LabRefusal(error.code === 'EADDRINUSE'
        ? `el puerto HTTP ${port} está ocupado.`
        : `no se pudo comprobar el puerto HTTP ${port}.`));
    });
    probe.listen(port, LOOPBACK, () => probe.close(resolve));
  });
}

async function serveCloud(root) {
  process.once('disconnect', () => process.exit(1));
  process.on('message', message => {
    if (message === 'shutdown') process.emit('SIGTERM');
  });
  process.channel.unref();

  const requireServer = requireCloud(root);
  const { Pool } = requireServer('pg');
  const { createPostgresPool } = requireServer('./postgres-runtime-config');
  const { applyMigrations } = requireServer('./postgres-migrations');
  const pool = createPostgresPool(Pool, process.env);
  try {
    await applyMigrations(pool);
    // Marcador vacío para el arranque del plano vigente. P10 retira esta compatibilidad.
    await pool.query("INSERT INTO control_plane_cutovers(id, snapshot_sha256, state) VALUES ('legacy-json-v1', $1, 'READY')",
      [process.env.BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256]);
  } finally { await pool.end(); }

  const runtime = requireServer('./runtime-operability');
  const listen = runtime.listenWithRuntime;
  runtime.listenWithRuntime = (app, ctx, port, _host, callback) => {
    const server = listen(app, ctx, Number(port), LOOPBACK, callback);
    // Express puede entregar el error de bind al callback y dejar workers vivos.
    server.once('error', () => process.exit(1));
    server.once('listening', () => process.send({ type: 'listening', port: server.address().port }));
    return server;
  };
  requireServer('./server.js');
}

async function runCloud(root, env, stateDir, stop) {
  const child = fork(__filename, ['--cloud-child', root], {
    execArgv: PRELOADS.flatMap(file => ['--require', path.join(HELPERS, file)]),
    cwd: stateDir, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  let ready = false;
  const startupTimer = setTimeout(() => child.kill(), 60_000);
  let stopTimer;
  const onStop = () => {
    if (!ready || !child.connected) { child.kill(); return; }
    child.send('shutdown', error => { if (error) child.kill(); });
    stopTimer = setTimeout(() => child.kill(), 16_000);
  };
  stop.signal.addEventListener('abort', onStop, { once: true });
  if (stop.signal.aborted) onStop();
  child.on('message', message => {
    if (ready || stop.signal.aborted || message?.type !== 'listening') return;
    const { port } = message;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    ready = true;
    clearTimeout(startupTimer);
    console.log(`ready url=http://${LOOPBACK}:${port}`);
  });
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => {
        if (stop.signal.aborted) resolve();
        else reject(new Error('Cloud terminó sin una orden de parada.'));
      });
    });
    return ready;
  } finally {
    clearTimeout(startupTimer);
    clearTimeout(stopTimer);
    stop.signal.removeEventListener('abort', onStop);
  }
}

async function runLocalCloud(args, { root = ROOT, env = process.env } = {}) {
  const target = adminTarget(env, { local: true });
  const settings = options(args, root, env);
  const config = labConnection(target);
  process.env.CATALOG_NET_POLICY = 'loopback';
  require(path.join(HELPERS, 'catalog-net-guard.cjs'));
  const admin = fn => withAdmin(root, config, async client => {
    await verifySentinel(client, target);
    return fn(client);
  });
  const db = `bgct_${randomBytes(12).toString('hex')}`;
  const stop = new AbortController();
  let checkingStartup = true;
  const onSignal = () => stop.abort('signal');
  const onEof = () => stop.abort(checkingStartup ? 'stdin-closed' : 'eof');
  const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK'];
  for (const signal of signals) process.on(signal, onSignal);
  const input = createInterface({ input: process.stdin, terminal: false });
  input.on('line', line => { if (line.trim() === 'stop') stop.abort('stop'); });
  input.once('close', onEof);
  let created = false;
  let stateDir;
  let retain = false;
  let phase = 'verificar el laboratorio o crear la base';
  try {
    await checkHttpPort(settings.port);
    // Con puerto automático, cede un turno a stdin antes de iniciar la operación PG.
    await nextTurn();
    checkingStartup = false;
    if (stop.signal.aborted) return;
    await admin(async client => {
      if (stop.signal.aborted) return;
      await client.query(`CREATE DATABASE "${db}" TEMPLATE template0`);
      created = true;
    });
    if (stop.signal.aborted) return;
    phase = 'preparar el estado temporal o arrancar Cloud';
    stateDir = fs.mkdtempSync(path.join(settings.stateParent, 'beatgaler-cloud-pg-'));
    console.log(`pg_port=${target.port}\npg_database_path=/${db}\nstate_dir=${stateDir}`);
    const ready = await runCloud(root, cloudEnv(env, target, db, stateDir, settings.port), stateDir, stop);
    retain = settings.keep && ready;
  } catch (error) {
    if (error instanceof LabRefusal) throw error;
    throw new Error(`falló la operación local al ${phase}.`);
  } finally {
    try {
      if (!retain) {
        try {
          if (created) await admin(client => client.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`));
        } finally {
          if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 });
        }
      }
      if (stop.signal.aborted) console.log(`stopped reason=${stop.signal.reason}`);
    } catch {
      throw new Error('falló la limpieza de la base o el estado temporal.');
    } finally {
      input.off('close', onEof);
      input.close();
      for (const signal of signals) process.off(signal, onSignal);
    }
  }
}

function main(args, options) {
  return runLocalCloud(args, options).catch(error => {
    console.error(`local-cloud-pg: ${error.message}`);
    process.exitCode = error instanceof LabRefusal ? 2 : 1;
  });
}

if (require.main === module) {
  const [mode, childRoot] = process.argv.slice(2);
  if (mode === '--cloud-child' && process.send) {
    serveCloud(childRoot).catch(() => process.exit(1));
  } else {
    void main(process.argv.slice(2));
  }
}

module.exports = { main };
