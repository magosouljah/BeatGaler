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

test('con dataDir relativo, cambiar de directorio no evita la comprobación del guardado completo', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-virtual-path-'));
  const cwd = process.cwd();
  try {
    for (const name of ['state', 'elsewhere']) fs.mkdirSync(path.join(root, name));
    process.chdir(root);
    const saved = [];
    installLegacyJsonCompatibility({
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
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
