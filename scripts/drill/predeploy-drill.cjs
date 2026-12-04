'use strict';
// Simulacro COMPLETO de predespliegue en LABORATORIO: backup → despliegue fallido → recuperación → despliegue → backup/restore.
//
//   node scripts/drill/predeploy-drill.cjs [--old fec598e] [--port 5180] [--beats 24] [--dir E:/777/tmp/drill] [--keep]
//
// Qué hace (cada paso deja su resultado en <dir>/run-<id>/result.json y los registros del Cloud en la misma carpeta):
//  0. Guardas: SOLO el PostgreSQL efímero 127.0.0.1:54329 con el centinela bg_test_lab.lab_identity; cerrojo heavy.lock;
//     bases propias bgct_drill_*_<id> (y solo esas se borran al final).
//  1. «Producción»: extrae la versión ANTERIOR (--old, por defecto fec598e) con git archive + npm ci en <dir>, y con SU código
//     prepara la base: migraciones de esa versión, corte JSON→PostgreSQL desde accounts-data.json/cloud-data.json en formato
//     antiguo (contraseña scrypt, proveedor Google con tokens, sesión antigua), activación nativa, bibliotecas, beats sembrados
//     por el flujo real con Telegram FALSO, ediciones, papelera y restauración. Arranca su Cloud e inicia sesión por HTTP.
//  2. Huella antes: recuento + md5 de TODAS las filas de TODAS las tablas.  3. Backup con scripts/backup/pg-backup.sh (file://).
//  4. Despliegue FALLIDO de la versión nueva (este árbol): un bloqueo sobre pending_signups hace fallar 0047 a mitad
//     (lock_timeout); se comprueba que el Cloud nuevo no escucha y que el anterior se niega (CATALOG_SCHEMA_AHEAD).
//  5. Recuperación: pg-restore.sh a una base NUEVA (verificación contra el manifiesto), huella = antes, adopt-restored (HELD),
//     Cloud ANTERIOR sobre la base restaurada, inicio de sesión y biblioteca.
//  6. Despliegue correcto (reintento sobre la base original): 0047 aplicada, Cloud nuevo, inicio de sesión, biblioteca, huella.
//  7. Backup del esquema nuevo → restore → adopt → Cloud NUEVO restaurado → inicio de sesión y biblioteca.
// Nada de AWS, Telegram, correo ni producción. Requiere WSL (psql/pg_dump/pg_restore 18) y Node en Windows.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const ROOT = path.resolve(__dirname, '..', '..');
const { Client } = require(path.join(ROOT, 'cloud-server', 'node_modules', 'pg'));
const ADMIN = 'postgres://bg_lab_admin@127.0.0.1:54329/postgres';
const INSTANCE_ID = 'bgct-m71ef-local-0123456789';
const LOCK = 'E:/777/app/BeatGaler-limpieza/locks/heavy.lock';
const HELPERS = path.join(ROOT, 'cloud-server', 'tests', 'helpers');
const PRELOADS = ['catalog-net-guard.cjs', 'no-dotenv.cjs', 'pg-port-guard.cjs'].map(file => path.join(HELPERS, file));

const { values } = parseArgs({ options: { old: { type: 'string', default: 'fec598e' }, port: { type: 'string', default: '5180' },
  beats: { type: 'string', default: '24' }, dir: { type: 'string', default: path.join(os.tmpdir(), 'beatgaler-drill') }, keep: { type: 'boolean', default: false } } });
const PORT = Number(values.port);
const BEATS = Number(values.beats);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65000 || !Number.isInteger(BEATS) || BEATS < 6 || BEATS > 200) {
  console.error('uso: predeploy-drill.cjs [--old <sha>] [--port 5180] [--beats 24] [--dir <carpeta>] [--keep]');
  process.exit(2);
}
const RUN = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)}_${crypto.randomBytes(2).toString('hex')}`;
const BASE = path.resolve(values.dir);
const WORK = path.join(BASE, `run-${RUN}`);
const WSL_STORE = `/tmp/bgct-drill-${RUN}`;
const result = { run: RUN, startedAt: new Date().toISOString(), steps: [] };
const created = [];
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const log = (...a) => console.log(`[drill ${new Date().toISOString().slice(11, 19)}]`, ...a);
function step(name, data) { result.steps.push({ name, at: new Date().toISOString(), ...data }); log(name, JSON.stringify(data)); save(); }
function save() { fs.mkdirSync(WORK, { recursive: true }); fs.writeFileSync(path.join(WORK, 'result.json'), JSON.stringify(result, null, 2)); }
function fail(message, data = {}) { const error = new Error(message); error.data = data; throw error; }
const toWsl = p => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`);

// ---------- PostgreSQL del laboratorio ----------
async function withDb(database, fn) {
  const url = new URL(ADMIN); url.pathname = `/${database}`;
  const client = new Client({ connectionString: url.href, ssl: false, connectionTimeoutMillis: 5000 });
  await client.connect();
  try { return await fn(client); } finally { await client.end().catch(() => {}); }
}
const dbUrl = name => { const u = new URL(ADMIN); u.pathname = `/${name}`; return u.href; };
async function verifySentinel() {
  const row = await withDb('postgres', async c => (await c.query('SELECT instance_id FROM bg_test_lab.lab_identity')).rows);
  if (row.length !== 1 || row[0].instance_id !== INSTANCE_ID) fail('STOP-ENV: el centinela del laboratorio no coincide');
}
async function createDb(name) {
  if (!/^bgct_drill_[a-z0-9_]+$/.test(name)) fail(`nombre de base no permitido: ${name}`);
  await withDb('postgres', c => c.query(`CREATE DATABASE "${name}" TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8'`));
  created.push(name);
}
async function dropOwn() {
  for (const name of created.reverse()) {
    if (!name.startsWith('bgct_drill_') || !name.endsWith(RUN.toLowerCase())) continue;
    await withDb('postgres', c => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)).catch(e => log('drop', name, e.message));
  }
}

// Huella de TODAS las tablas: recuento + md5 de las filas (texto de ROW) ordenadas. `columns` fija el conjunto de columnas
// (las de antes) para comparar después de migraciones que solo añaden columnas.
async function fingerprint(database, columns = null) {
  return withDb(database, async c => {
    const tables = (await c.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).rows.map(r => r.tablename);
    const out = {};
    for (const t of tables) {
      const all = (await c.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position", [t])).rows.map(r => r.column_name);
      const cols = columns?.[t] ? columns[t].cols.filter(col => all.includes(col)) : all;
      if (columns?.[t] && cols.length !== columns[t].cols.length) { out[t] = { cols, n: -1, md5: 'COLUMNS_MISSING' }; continue; }
      const list = cols.map(col => `"${col}"`).join(', ');
      const r = (await c.query(`SELECT count(*)::bigint::text AS n, md5(coalesce(string_agg(x, E'\\n' ORDER BY x COLLATE "C"), '')) AS md5
        FROM (SELECT (ROW(${list}))::text AS x FROM "${t}") s`)).rows[0];
      out[t] = { cols, n: Number(r.n), md5: r.md5 };
    }
    return out;
  });
}
function compare(before, after) {
  const diff = [];
  for (const [t, b] of Object.entries(before)) {
    const a = after[t];
    if (!a) diff.push({ table: t, reason: 'MISSING' });
    else if (a.n !== b.n || a.md5 !== b.md5) diff.push({ table: t, before: b.n, after: a.n, md5Equal: a.md5 === b.md5 });
  }
  const added = Object.keys(after).filter(t => !before[t]);
  return { tables: Object.keys(before).length, equal: Object.keys(before).length - diff.length, diff, added };
}
const digest = fp => sha(JSON.stringify(Object.entries(fp).map(([t, v]) => [t, v.n, v.md5])));
async function library(database) {
  return withDb(database, async c => ({
    users: (await c.query('SELECT count(*)::int AS n FROM users')).rows[0].n,
    providers: (await c.query('SELECT provider, count(*)::int AS n FROM provider_identities GROUP BY 1 ORDER BY 1')).rows,
    beats: (await c.query('SELECT user_id, state, count(*)::int AS n FROM catalog_beats GROUP BY 1, 2 ORDER BY 1, 2')).rows,
    edited: (await c.query("SELECT count(*)::int AS n FROM catalog_beats WHERE version > 1")).rows[0].n,
    fileVersions: (await c.query('SELECT count(*)::int AS n FROM catalog_file_versions')).rows[0].n,
    tags: (await c.query('SELECT count(*)::int AS n FROM catalog_beat_tags')).rows[0].n,
    rowChecksum: (await c.query("SELECT md5(string_agg(beat_id || ':' || version::text || ':' || coalesce(name_search, ''), ',' ORDER BY beat_id COLLATE \"C\")) AS h FROM catalog_beats")).rows[0].h,
    migrations: (await c.query('SELECT count(*)::int AS n, max(version) AS last FROM schema_migrations')).rows[0],
    restoreHold: (await c.query("SELECT count(*)::int AS n FROM catalog_libraries WHERE restore_hold")).rows[0].n,
  }));
}

// ---------- Árboles de código ----------
function oldTree(rev) {
  const full = spawnSync('git', ['rev-parse', '--verify', `${rev}^{commit}`], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(full)) fail(`commit desconocido: ${rev}`);
  const dir = path.join(BASE, `old-${full.slice(0, 12)}`);
  if (!fs.existsSync(path.join(dir, 'cloud-server', 'node_modules', '.package-lock.json'))) {
    fs.mkdirSync(dir, { recursive: true });
    const tar = path.join(BASE, `old-${full.slice(0, 12)}.tar`);
    const a = spawnSync('git', ['archive', '--format=tar', '-o', tar, full, 'cloud-server'], { cwd: ROOT, encoding: 'utf8' });
    if (a.status !== 0) fail('git archive falló', { stderr: a.stderr });
    const x = spawnSync('tar', ['-xf', tar, '-C', dir], { encoding: 'utf8' });
    if (x.status !== 0) fail('tar falló', { stderr: x.stderr });
    const n = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund', '--ignore-scripts'],
      { cwd: path.join(dir, 'cloud-server'), encoding: 'utf8', shell: process.platform === 'win32', timeout: 900_000 });
    if (n.status !== 0) fail('npm ci de la versión anterior falló', { stderr: String(n.stderr).slice(-800) });
  }
  return { sha: full, root: dir };
}

// ---------- Procesos Cloud ----------
const KEY_B64 = crypto.randomBytes(32).toString('base64');
const PEPPER = crypto.randomBytes(32).toString('hex');
function cloudEnv({ database, stateDir, snapshot, port }) {
  const tmp = path.join(WORK, 'tmp');
  const s = sub => path.join(WORK, sub);
  return {
    PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: tmp, TMP: tmp, TMPDIR: tmp, USERPROFILE: process.env.USERPROFILE,
    NODE_ENV: 'development', BEATGALER_DEPLOYMENT_ENV: 'test', PORT: String(port),
    CATALOG_NET_POLICY: 'loopback', BEATGALER_TEST_PG_ALLOW: '127.0.0.1:54329',
    DATABASE_URL: dbUrl(database), PGPASSFILE: s('no-pgpass'), BEATGALER_POSTGRES_ENABLED: 'true', BEATGALER_POSTGRES_SSL_MODE: 'disable',
    BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256: snapshot || '0'.repeat(64),
    BEATGALER_SECRET_ENVELOPE_PROVIDER: 'development', BEATGALER_SECRET_ENVELOPE_KEY_B64: KEY_B64, BEATGALER_SECRET_ENVELOPE_KEY_VERSION: '1',
    BEATGALER_SIGNUP_PEPPER: PEPPER, BEATGALER_STATE_DIR: stateDir, BEATGALER_SHUTDOWN_GRACE_MS: '2000',
    BEATGALER_PUBLIC_REGISTRATION: '0', BEATGALER_PENDING_SIGNUP_ENABLED: '0', BEATGALER_OAUTH_PUBLIC_BASE: `https://127.0.0.1:${port}`,
    BEATGALER_DIRECT_TRANSPORT: 'false', BEATGALER_DIRECT_REQUIRED: 'false', BILLING_PROVIDER_ENVIRONMENT: 'sandbox',
    BEATGALER_CATALOG_NATIVE_ENABLED: 'true', BEATGALER_CATALOG_DIRECT_ENABLED: 'true', BEATGALER_CATALOG_PREFIX_PACKS_ENABLED: 'true',
    BEATGALER_CATALOG_DIRECT_PREWARM_BOTS: '0', DIRECT_DIAGNOSTICS_DIR: s('diag'), BEATGALER_PROJECT_UPLOAD_TEMP_DIR: `${s('uploads')}${path.sep}`,
    TRANSPORT_BOTS_FILE: s('no-pool.json'), TRANSPORT_POOL_STATE: s('pool-state.json'), MASTERS_FILE: s('no-masters.json'),
    VAULT_REGISTRY_FILE: s('vaults.json'), AWS_CONFIG_FILE: s('no-aws-config'), AWS_SHARED_CREDENTIALS_FILE: s('no-aws-credentials'),
    AWS_EC2_METADATA_DISABLED: 'true',
  };
}
function startCloud(label, { root, mode, database, stateDir, snapshot }) {
  const logFile = path.join(WORK, `cloud-${label}.log`);
  const fd = fs.openSync(logFile, 'a');
  const env = { ...cloudEnv({ database, stateDir, snapshot, port: PORT }),
    DRILL: JSON.stringify({ root, mode, beats: BEATS, accounts: ACCOUNTS.map(({ password, ...rest }) => rest) }) };
  const child = fork(path.join(__dirname, 'drill-cloud.cjs'), [], { cwd: WORK, env, execArgv: PRELOADS.flatMap(f => ['--require', f]), stdio: ['ignore', fd, fd, 'ipc'] });
  const messages = [];
  let exited = null;
  child.on('message', m => messages.push(m));
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  const tail = () => fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-15);
  return {
    child, logFile, messages, tail, get exited() { return exited; },
    async wait(type, ms) {
      const t0 = Date.now();
      for (;;) {
        const m = messages.find(x => x.type === type);
        if (m) return m;
        const failed = messages.find(x => x.type === 'failed');
        if (failed || exited) return null;
        if (Date.now() - t0 > ms) return null;
        await new Promise(r => setTimeout(r, 200));
      }
    },
    async ready(ms = 120_000) {
      const t0 = Date.now();
      let lastError = null;
      for (;;) {
        if (exited || messages.some(x => x.type === 'failed')) return { ok: false, exited, failed: messages.find(x => x.type === 'failed') };
        try {
          // Vivo = /healthz 200 (escucha tras el arranque completo). /readyz se informa aparte: en el laboratorio sus
          // dependencias externas (Telegram/MASTER reales) no existen y puede responder 503 por diseño.
          const h = await fetch(`http://127.0.0.1:${PORT}/healthz`);
          if (h.status === 200) {
            const health = await h.json().catch(() => null);
            const r = await fetch(`http://127.0.0.1:${PORT}/readyz`);
            const body = await r.json().catch(() => null);
            const failing = body && typeof body === 'object' ? Object.entries(body.checks || {}).filter(([, v]) => v && v.ok === false).map(([k, v]) => `${k}:${v.code || v.reason || 'fail'}`) : null;
            return { ok: true, status: h.status, readyz: r.status, readyzFailing: failing, body: health, ms: Date.now() - t0 };
          }
        } catch (error) { lastError = String(error?.cause?.code || error?.message || error); }
        if (Date.now() - t0 > ms) return { ok: false, timeout: true, lastError };
        await new Promise(r => setTimeout(r, 300));
      }
    },
    async stop() {
      if (exited) return exited;
      try { child.send('shutdown'); } catch { /* sin canal */ }
      for (let i = 0; i < 50 && !exited; i++) await new Promise(r => setTimeout(r, 200));
      if (!exited) { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); for (let i = 0; i < 25 && !exited; i++) await new Promise(r => setTimeout(r, 200)); }
      return exited;
    },
  };
}

// ---------- Cuentas en formato antiguo (accounts-data.json) ----------
const ACCOUNTS = [
  { key: 'alpha', userId: 'usr_drill_alpha', username: 'alpha#0001', email: 'alpha@drill.test', password: `Drill-A-${crypto.randomBytes(6).toString('base64url')}`,
    chatId: '-1009000000101', library: true },
  { key: 'beta', userId: 'usr_drill_beta', username: 'beta#0002', email: 'beta@drill.test', password: `Drill-B-${crypto.randomBytes(6).toString('base64url')}`,
    chatId: '-1009000000102', google: '104857600000000000001' },
];
const OLD_SESSION_TOKEN = crypto.randomBytes(32).toString('hex');
function writeLegacyState(stateDir) {
  fs.mkdirSync(stateDir, { recursive: true });
  const now = Date.now();
  const users = ACCOUNTS.map(acc => {
    const salt = crypto.randomBytes(16).toString('hex');
    return { id: acc.userId, username: acc.username, usernameSource: 'beatgaler', email: acc.email,
      passwordHash: crypto.scryptSync(acc.password, Buffer.from(salt, 'hex'), 64).toString('hex'), passwordSalt: salt, createdAt: now - 86_400_000 * 20,
      ...(acc.google ? { providers: { google: { id: acc.google, email: acc.email, name: acc.key, accessToken: `drill-access-${acc.key}`, refreshToken: `drill-refresh-${acc.key}`,
        tokenExpiresAt: now + 3_600_000, connectedAt: now - 86_400_000 } } } : {}) };
  });
  const auth = { users, sessions: { [sha(OLD_SESSION_TOKEN)]: { userId: ACCOUNTS[0].userId, createdAt: now - 3_600_000, expiresAt: now + 86_400_000 * 30 } } };
  const persistent = { linkedAccounts: {}, uploadedFiles: {}, beatTopics: {}, pendingTopicDeletes: {}, messageRedirects: {} };
  fs.writeFileSync(path.join(stateDir, 'accounts-data.json'), `${JSON.stringify(auth, null, 2)}\n`);
  fs.writeFileSync(path.join(stateDir, 'cloud-data.json'), `${JSON.stringify(persistent, null, 2)}\n`);
}
function hashDir(dir) {
  return Object.fromEntries(fs.readdirSync(dir).filter(f => fs.statSync(path.join(dir, f)).isFile()).sort().map(f => [f, sha(fs.readFileSync(path.join(dir, f))).slice(0, 16)]));
}

// ---------- HTTP: inicio de sesión y biblioteca, con la API de cada versión ----------
async function http(method, url, { body, headers = {} } = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text.slice(0, 200); }
  return { status: r.status, data, cookies: r.headers.getSetCookie?.() ?? [] };
}
async function loginAndLibrary(version, account) {
  const installation = `drill-install-${account.key}`;
  const login = version === 'old'
    ? await http('POST', '/auth/login', { body: { identifier: account.email, password: account.password, beatgalerUserId: installation } })
    : await http('POST', '/auth/login', { headers: { 'x-beatgaler-client': 'web' }, body: { email: account.email, password: account.password, beatgalerUserId: installation } });
  const out = { account: account.key, login: login.status };
  if (login.status !== 200) return { ...out, error: typeof login.data === 'string' ? login.data : login.data?.error || login.data?.code };
  const jar = Object.fromEntries(login.cookies.map(line => line.split(';')[0].split('=')).map(([k, ...v]) => [k, v.join('=')]));
  const token = login.data?.token || login.data?.session_token || login.data?.sessionToken || null;
  const auth = token ? { authorization: `Bearer ${token}` }
    : { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), 'x-beatgaler-csrf': jar['__Host-beatgaler_csrf'] || '', 'x-beatgaler-client': 'web' };
  out.via = token ? 'bearer' : 'cookie';
  const me = await http('POST', '/auth/account', { headers: auth, body: {} });
  out.account_status = me.status;
  out.account_user = me.data?.user?.id || me.data?.id || me.data?.user_id || null;
  const ctx = await http('GET', '/catalog/v1/context', { headers: auth });
  out.context = ctx.status;
  if (ctx.status === 200) {
    const beats = [];
    let cursor = null;
    for (let i = 0; i < 20; i++) {
      const q = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
      const page = await http('GET', `/catalog/v1/beats?${q}`, { headers: auth });
      if (page.status !== 200) { out.beats_error = page.status; break; }
      const items = page.data?.items || page.data?.beats || [];
      beats.push(...items);
      cursor = page.data?.nextCursor || page.data?.next_cursor || null;
      if (!cursor) break;
    }
    out.beats_listed = beats.length;
    out.beats_listed_sha = sha(JSON.stringify(beats.map(b => [b.id || b.beat_id, String(b.version), b.name, [...(b.tags || [])].sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))));
    const trash = await http('GET', '/catalog/v1/beats?state=TRASH&limit=100', { headers: auth });
    out.trash_listed = trash.status === 200 ? (trash.data?.items || trash.data?.beats || []).length : `HTTP ${trash.status}`;
    const facets = await http('GET', '/catalog/v1/facets', { headers: auth });
    out.facets = facets.status;
    out.tag_facets = facets.status === 200 ? (facets.data?.tags || facets.data?.items || []).length : null;
  }
  return out;
}
async function oldSessionProbe(version) {
  const r = await http('POST', '/auth/account', { headers: { authorization: `Bearer ${OLD_SESSION_TOKEN}`, ...(version === 'new' ? { 'x-beatgaler-client': 'web' } : {}) }, body: {} });
  return r.status;
}

// ---------- Backup y restore con las herramientas reales (en WSL) ----------
function wsl(script, env = {}) {
  const exports = Object.entries({ PGHOST: '127.0.0.1', PGPORT: '54329', PGUSER: 'bg_lab_admin', PGPASSFILE: '/dev/null', ...env })
    .map(([k, v]) => `export ${k}='${String(v).replace(/'/g, "'\\''")}'`).join('; ');
  const r = spawnSync('wsl', ['-d', 'Ubuntu', '--', 'bash', '-c', `${exports}; cd '${toWsl(ROOT)}'; ${script}`], { encoding: 'utf8', timeout: 600_000, windowsHide: true });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
function backup(database, id) {
  const r = wsl(`mkdir -p ${WSL_STORE}/store && { [ -f ${WSL_STORE}/pass ] || { head -c 48 /dev/urandom | base64 > ${WSL_STORE}/pass; chmod 600 ${WSL_STORE}/pass; }; } && BACKUP_DB='${database}' BACKUP_ID='${id}' bash scripts/backup/pg-backup.sh && cat ${WSL_STORE}/store/${id}.manifest.json.sha256 && cat ${WSL_STORE}/store/${id}.manifest.json`,
  { BACKUP_TARGET: `file://${WSL_STORE}/store`, BACKUP_PASSPHRASE_FILE: `${WSL_STORE}/pass` });
  const manifestSha = (r.out.match(/^([0-9a-f]{64}) {2}bk-/m) || [])[1] || null;
  let manifest = null; try { manifest = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { /* lo informa status */ }
  return { status: r.status, manifestSha, manifest, line: (r.out.match(/backup OK .*/) || [r.out.slice(-400)])[0] };
}
function restore(id, target) {
  const r = wsl(`bash scripts/backup/pg-restore.sh '${id}' '${target}'`, { BACKUP_SOURCE: `file://${WSL_STORE}/store`, BACKUP_PASSPHRASE_FILE: `${WSL_STORE}/pass` });
  if (r.status === 0) created.push(target);
  return { status: r.status, checks: r.out.split('\n').filter(l => /^ok |VERIFICACI|restore verificado|BACKUP_CORRUPT|ya existe/.test(l)) };
}
function adopt(target, id, manifestSha) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'backup', 'adopt-restored.cjs'), id, manifestSha],
    { encoding: 'utf8', env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, DATABASE_URL_ADOPT: dbUrl(target) }, timeout: 120_000 });
  let parsed = null; try { parsed = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch { /* texto */ }
  return { status: r.status, result: parsed || String(r.stdout || r.stderr).slice(-300) };
}

// ---------- Simulacro ----------
async function main() {
  try { fs.mkdirSync(path.dirname(LOCK), { recursive: true }); fs.writeFileSync(LOCK, `drill ${new Date().toISOString()}\n`, { flag: 'wx' }); }
  catch { console.error('ocupado: heavy.lock existe; espera y reintenta'); process.exit(9); }
  const releaseLock = () => { try { if (fs.readFileSync(LOCK, 'utf8').startsWith('drill ')) fs.unlinkSync(LOCK); } catch { /* ya no está */ } };
  process.on('exit', releaseLock);
  for (const sub of ['tmp', 'diag', 'uploads']) fs.mkdirSync(path.join(WORK, sub), { recursive: true });
  const id = RUN.toLowerCase();
  const P = `bgct_drill_prod_${id}`; const R1 = `bgct_drill_restore_r1_${id}`; const R2 = `bgct_drill_restore_r2_${id}`;
  let cloud = null;
  const stopCloud = async () => { if (cloud) { await cloud.stop(); cloud = null; } };
  try {
    await verifySentinel();
    step('0-guardas', { admin: '127.0.0.1:54329', instance: INSTANCE_ID, port: PORT, work: WORK });
    const old = oldTree(values.old);
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
    const dirty = spawnSync('git', ['status', '--porcelain', '--', 'cloud-server', 'scripts/backup'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
    step('1-versiones', { anterior: old.sha, nueva: head, nueva_con_cambios_sin_commit_en_cloud_o_backup: Boolean(dirty) });

    // 1. «Producción» con la versión anterior.
    const stateProd = path.join(WORK, 'state-prod');
    writeLegacyState(stateProd);
    await createDb(P);
    cloud = startCloud('1-anterior-siembra', { root: old.root, mode: 'seed', database: P, stateDir: stateProd });
    const prepared = await cloud.wait('prepared', 120_000);
    if (!prepared) fail('la versión anterior no preparó la base', { tail: cloud.tail() });
    const seeded = await cloud.wait('seeded', 120_000 + BEATS * 5000);
    const readyOld = await cloud.ready();
    if (!seeded || !readyOld.ok) fail('la versión anterior no sembró o no arrancó', { readyOld, tail: cloud.tail() });
    const snapshot = prepared.snapshotSha256;
    const oldLogins = [];
    for (const acc of ACCOUNTS) oldLogins.push(await loginAndLibrary('old', acc));
    step('1-produccion-anterior', { migraciones: prepared.migrations, corte: { snapshot: snapshot.slice(0, 16), counts: prepared.counts }, siembra: seeded.summary,
      readyz: readyOld.status, logins: oldLogins, sesion_antigua_json: await oldSessionProbe('old') });
    await stopCloud();
    const stateHashBefore = hashDir(stateProd);

    // 2-3. Huella y backup.
    const F0 = await fingerprint(P);
    const L0 = await library(P);
    step('2-huella-antes', { tablas: Object.keys(F0).length, filas: Object.values(F0).reduce((s, v) => s + v.n, 0), digest: digest(F0), biblioteca: L0 });
    const B1 = backup(P, `bk-drill-pre-${id}`);
    if (B1.status !== 0 || !B1.manifestSha) fail('backup previo falló', B1);
    step('3-backup-previo', { id: `bk-drill-pre-${id}`, line: B1.line, manifest_sha256: B1.manifestSha, manifest_counts: B1.manifest?.counts, migrations: B1.manifest?.migrations });

    // 4. Despliegue FALLIDO: 0047 no obtiene el bloqueo de pending_signups (sesión ajena abierta) → lock_timeout a mitad.
    const blocker = new Client({ connectionString: dbUrl(P), ssl: false });
    await blocker.connect();
    await blocker.query('BEGIN'); await blocker.query('LOCK TABLE pending_signups IN ACCESS SHARE MODE');
    cloud = startCloud('4-nueva-fallida', { root: ROOT, mode: 'serve', database: P, stateDir: stateProd, snapshot });
    const failed = await cloud.ready(90_000);
    await blocker.query('ROLLBACK').catch(() => {}); await blocker.end().catch(() => {});
    const failedExit = await cloud.stop();
    const partial = await withDb(P, async c => ({
      migrations: (await c.query('SELECT version FROM schema_migrations WHERE version > $1 ORDER BY 1', ['0042'])).rows.map(r => r.version),
      users_auth_generation: (await c.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'auth_generation'")).rows[0].n,
    }));
    const tailFailed = fs.readFileSync(cloud.logFile, 'utf8').split(/\r?\n/).filter(l => /lock|STOP|migrat|0047|Error|refus/i.test(l)).slice(-6);
    cloud = null;
    cloud = startCloud('4-anterior-sobre-base-a-medias', { root: old.root, mode: 'serve', database: P, stateDir: stateProd, snapshot });
    const oldOnPartial = await cloud.ready(60_000);
    const oldRefusal = fs.readFileSync(cloud.logFile, 'utf8').split(/\r?\n/).filter(l => /SCHEMA_AHEAD|STOP|refus|unknown/i.test(l)).slice(-3);
    await stopCloud();
    step('4-despliegue-fallido', { nueva_escucha: failed.ok, nueva_salida: failedExit, migraciones_aplicadas_tras_fallo: partial.migrations,
      columnas_0047_presentes: partial.users_auth_generation, log_nueva: tailFailed, anterior_escucha: oldOnPartial.ok, log_anterior: oldRefusal,
      estado: !failed.ok && !oldOnPartial.ok ? 'CAIDO: ninguna versión arranca sobre la base a medias' : 'INESPERADO' });

    // 5. Recuperación: restore a base NUEVA → huella → adopt (HELD) → versión anterior sobre la restaurada.
    const rest1 = restore(`bk-drill-pre-${id}`, R1);
    if (rest1.status !== 0) fail('restore R1 falló', rest1);
    const FR1 = await fingerprint(R1);
    const cmpR1 = compare(F0, FR1);
    const ad1 = adopt(R1, `bk-drill-pre-${id}`, B1.manifestSha);
    const stateR1 = path.join(WORK, 'state-r1'); fs.cpSync(stateProd, stateR1, { recursive: true });
    cloud = startCloud('5-anterior-restaurada', { root: old.root, mode: 'serve', database: R1, stateDir: stateR1, snapshot });
    const readyR1 = await cloud.ready();
    const r1Logins = [];
    if (readyR1.ok) for (const acc of ACCOUNTS) r1Logins.push(await loginAndLibrary('old', acc));
    await stopCloud();
    step('5-recuperacion-anterior', { restore: rest1, huella: { ...cmpR1, digest_igual: digest(FR1) === digest(F0) }, adopt: ad1, readyz: readyR1.ok ? readyR1.status : readyR1,
      logins: r1Logins, biblioteca: await library(R1) });

    // 6. Despliegue correcto: reintento sobre la base original (bloqueo retirado).
    cloud = startCloud('6-nueva-despliegue', { root: ROOT, mode: 'serve', database: P, stateDir: stateProd, snapshot });
    const readyNew = await cloud.ready(180_000);
    if (!readyNew.ok) fail('la versión nueva no arrancó en el reintento', { readyNew, tail: cloud.tail() });
    const F1pre = await fingerprint(P, F0);
    const cmpDeploy = compare(F0, F1pre);
    const newLogins = [];
    for (const acc of ACCOUNTS) newLogins.push(await loginAndLibrary('new', acc));
    const oldSessionNew = await oldSessionProbe('new');
    const preflightLine = fs.readFileSync(cloud.logFile, 'utf8').split(/\r?\n/).filter(l => /preflight|migrat/i.test(l)).slice(-3);
    await stopCloud();
    const L1 = await library(P);
    step('6-despliegue-nueva', { readyz: readyNew.status, sourceSha: readyNew.body?.sourceSha ?? null, arranque_ms: readyNew.ms, log: preflightLine,
      huella_columnas_antiguas_tras_migrar: cmpDeploy, logins: newLogins, sesion_antigua_json: oldSessionNew, biblioteca: L1,
      biblioteca_igual: L1.rowChecksum === L0.rowChecksum && JSON.stringify(L1.beats) === JSON.stringify(L0.beats),
      state_dir_sin_cambios: JSON.stringify(hashDir(stateProd)) === JSON.stringify(stateHashBefore) });

    // 7. Backup del esquema nuevo → restore → adopt → Cloud NUEVO restaurado.
    const FP = await fingerprint(P);
    const B2 = backup(P, `bk-drill-post-${id}`);
    if (B2.status !== 0 || !B2.manifestSha) fail('backup posterior falló', B2);
    const rest2 = restore(`bk-drill-post-${id}`, R2);
    if (rest2.status !== 0) fail('restore R2 falló', rest2);
    const FR2 = await fingerprint(R2);
    const ad2 = adopt(R2, `bk-drill-post-${id}`, B2.manifestSha);
    const stateR2 = path.join(WORK, 'state-r2'); fs.cpSync(stateProd, stateR2, { recursive: true });
    cloud = startCloud('7-nueva-restaurada', { root: ROOT, mode: 'serve', database: R2, stateDir: stateR2, snapshot });
    const readyR2 = await cloud.ready(180_000);
    const r2Logins = [];
    if (readyR2.ok) for (const acc of ACCOUNTS) r2Logins.push(await loginAndLibrary('new', acc));
    const tailR2 = readyR2.ok ? [] : cloud.tail();
    await stopCloud();
    step('7-backup-restore-nueva', { backup: { line: B2.line, manifest_sha256: B2.manifestSha, migrations: B2.manifest?.migrations, counts: B2.manifest?.counts },
      restore: rest2, huella: { ...compare(FP, FR2), digest_igual: digest(FR2) === digest(FP) }, adopt: ad2, readyz: readyR2.ok ? readyR2.status : readyR2, log: tailR2,
      logins: r2Logins, biblioteca: await library(R2) });
    result.ok = true;
  } catch (error) {
    result.ok = false;
    result.error = { message: error.message, data: error.data, stack: String(error.stack).split('\n').slice(0, 4) };
    log('ERROR', error.message, JSON.stringify(error.data || {}).slice(0, 1500));
    if (cloud) await stopCloud().catch(() => {});
  } finally {
    if (!values.keep) {
      await dropOwn();
      wsl(`rm -rf ${WSL_STORE}`);
      result.cleanup = { databases_dropped: created, wsl_store_removed: WSL_STORE };
    } else result.cleanup = { kept: created, wsl_store: WSL_STORE };
    result.finishedAt = new Date().toISOString();
    save();
    log('resultado', path.join(WORK, 'result.json'), result.ok ? 'OK' : 'FALLO');
    releaseLock();
    process.exitCode = result.ok ? 0 : 1;
  }
}
main();
