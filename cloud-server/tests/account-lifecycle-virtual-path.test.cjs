'use strict';

// E4c: el filtro del ciclo de vida y la capa virtual usan la misma ruta, fijada al instalar esa capa. Con un `dataDir`
// relativo, cambiar después de directorio no los separa. Proceso propio: instala los parches de fs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { installAccountLifecycle } = require('../account-lifecycle');
const { installLegacyJsonCompatibility } = require('../control-plane-json-compat');
const { createGuardContext } = require('../account-route-guards');

const { writeFileSync } = fs;
test.afterEach(() => {
  fs.writeFileSync = writeFileSync;
  delete fs[Symbol.for('beatgaler.accountLifecyclePersistenceFilter')];
});

test('el runtime PG exige el puente virtual de su propio archivo de cuentas', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-pg-without-bridge-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const options = { postgresAuthority: true, env: {} };
  const ctx = createGuardContext();
  const refuse = () => {
    assert.throws(() => installAccountLifecycle(ctx, { ...options, dataDir }), {
      code: 'ACCOUNT_LIFECYCLE_VIRTUAL_IDENTITY_REQUIRED',
      message: 'PostgreSQL account lifecycle requires the virtual accounts JSON bridge.',
    });
    assert.equal(ctx.entries.accountLifecycle, undefined, 'la instalación fallida no ocupa el contexto');
  };
  refuse();
  const uninstall = installLegacyJsonCompatibility({
    fsModule: fs, authPath: path.join(dataDir, 'other', 'accounts-data.json'),
    persistentPath: path.join(dataDir, 'other', 'cloud-data.json'),
    runtime: {}, initialAuth: { users: [] }, initialPersistent: {},
  });
  try {
    refuse();
  } finally {
    uninstall();
  }
});

test('el runtime JSON guarda el vault en su .tmp físico sin puente', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-json-path-'));
  try {
    assert.doesNotThrow(() => installAccountLifecycle(createGuardContext(), { dataDir, env: {} }));
    const file = path.join(dataDir, 'accounts-data.json.tmp');
    const accounts = { users: [{ id: 'usr_json', storageChatId: '-1002', storageChatTitle: 'Vault JSON' }], sessions: {} };
    fs.writeFileSync(file, JSON.stringify(accounts, null, 2));
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(accounts, null, 2));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('con dataDir relativo, cambiar de directorio no evita la comprobación del guardado completo', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-virtual-path-'));
  const cwd = process.cwd();
  let uninstall;
  try {
    for (const name of ['state', 'elsewhere']) fs.mkdirSync(path.join(root, name));
    process.chdir(root);
    const saved = [];
    uninstall = installLegacyJsonCompatibility({
      fsModule: fs, authPath: path.join('state', 'accounts-data.json'), persistentPath: path.join('state', 'cloud-data.json'),
      runtime: { saveAuthSnapshot: value => saved.push(value) }, initialAuth: { users: [], sessions: {} }, initialPersistent: {},
    });
    const lifecycle = installAccountLifecycle(createGuardContext(), {
      express: { application: {}, json: () => (_req, _res, next) => next() }, postgresAuthority: true, dataDir: 'state', env: {},
    });
    lifecycle.api.state.deletedUserIds.add('usr_deleted');
    const file = path.resolve('state', 'accounts-data.json.tmp');
    process.chdir('elsewhere');
    // El filtro quitaría esta cuenta, y con ella su vault.
    const users = [{ id: 'usr_deleted', storageChatId: '-1001' }];
    assert.throws(() => fs.writeFileSync(file, JSON.stringify({ users })), { code: 'LEGACY_VAULT_WRITE_BLOCKED' });
    assert.equal(fs.existsSync(file), false, 'nada quedó preparado');
    assert.deepEqual(saved, []);
    // La misma ruta relativa es ahora otro archivo, que no es virtual.
    fs.mkdirSync('state');
    fs.writeFileSync(path.join('state', 'accounts-data.json.tmp'), JSON.stringify({ users: [{ id: 'usr_json', storageChatId: '-1002' }] }));
    const [foreign] = JSON.parse(fs.readFileSync(path.join('state', 'accounts-data.json.tmp'), 'utf8')).users;
    assert.deepEqual(foreign, { id: 'usr_json', storageChatId: '-1002' });
  } finally {
    uninstall?.();
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
