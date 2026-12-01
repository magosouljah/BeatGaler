'use strict';

// Modo JSON (desarrollo y pruebas, hasta E6): la misma interfaz que identity-vaults, con los mismos bytes en disco que
// escribía server-core. Los intentos solo viven en el proceso.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createJsonVaults } = require('../identity-vaults-json');
const { createSessionAuthority, VAULT_OPERATIONS } = require('../session-authority');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { createMasterDouble } = require('./helpers/master-double.cjs');

const attemptId = '12345678-abcd-4abc-8abc-123456789abc';
const another = '22345678-abcd-4abc-8abc-123456789abc';

function fixture(users) {
  const rebound = [];
  const json = createJsonVaults({ readUsers: () => users, rebindStorage: user => rebound.push(user) });
  json.onAssign(({ userId, chatId, title, createdAt }) => Object.assign(users.find(user => user.id === userId), {
    storageChatId: chatId, storageChatTitle: title, storageCreatedAt: createdAt,
  }));
  return { rebound, vaults: createSessionAuthority({ vaults: json.operations }).vaults };
}

test('el adaptador JSON toma las mismas decisiones que PostgreSQL, con intentos en memoria', async () => {
  const users = [{ id: 'one' }, { id: 'two', storageChatId: -1002, storageChatTitle: 'Two', storageCreatedAt: 7 }];
  const { rebound, vaults } = fixture(users);
  assert.deepEqual(Object.keys(vaults).sort(), [...VAULT_OPERATIONS].sort());
  const two = { telegram_chat_id: '-1002', title: 'Two', created_at: new Date(7) };
  assert.deepEqual([await vaults.read('one'), await vaults.read('missing'), await vaults.read('two')], [null, null, two]);
  const one = { userId: 'one', attemptId };
  assert.deepEqual(await vaults.begin({ ...one, userId: 'two', limit: 1 }), { status: 'assigned', vault: two });
  assert.deepEqual(await vaults.begin({ ...one, limit: 1 }), { status: 'full' });
  assert.deepEqual(await vaults.begin({ ...one, limit: 2 }), { status: 'create' });
  assert.deepEqual(await vaults.begin({ ...one, attemptId: another, limit: 2 }), { status: 'pending' });
  users.push({ id: 'three' });
  assert.deepEqual(await vaults.begin({ userId: 'three', attemptId: another, limit: 2 }), { status: 'full' }, 'un intento ocupa una plaza');
  assert.equal(await vaults.cancel({ userId: 'one', attemptId: another }), false);
  assert.equal(await vaults.cancel(one), true);
  assert.equal(await vaults.cancel(one), false);
  await vaults.begin({ ...one, limit: 2 });

  const input = { ...one, chatId: '-1001', title: 'One', createdAt: 9 };
  await assert.rejects(vaults.assign({ ...input, attemptId: another }), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
  // Un chat ajeno no se comparte, pero su evidencia impide cancelar.
  assert.deepEqual(await vaults.assign({ ...input, chatId: '-1002' }), { status: 'conflict' });
  assert.equal(await vaults.cancel(one), false);
  assert.deepEqual(rebound, []);
  const assigned = { status: 'assigned', vault: { telegram_chat_id: '-1001', title: 'One', created_at: new Date(9) } };
  assert.deepEqual(await vaults.assign({ ...input, attemptId: undefined }), assigned);
  assert.deepEqual(users[0], { id: 'one', storageChatId: '-1001', storageChatTitle: 'One', storageCreatedAt: 9 });
  assert.deepEqual(rebound, [users[0]]);
  assert.deepEqual(await vaults.assign({ ...input, attemptId: undefined, title: 'Other' }), assigned);
  assert.deepEqual(await vaults.assign({ ...input, attemptId: undefined, chatId: '-1003' }), { status: 'conflict' });
  assert.equal(rebound.length, 1, 'repetir o perder no escribe');
  for (const operation of ['begin', 'assign', 'cancel']) {
    await assert.rejects(vaults[operation]({ userId: 'missing', attemptId, chatId: '-1004' }), { code: 'SESSION_INVALID' });
  }
});

test('un login en modo JSON crea el grupo y escribe los mismos bytes, también en los vínculos que ya existen', async () => {
  let sends = 0;
  const own = { beatgalerAccountId: account.id, beatgalerUsername: 'old', connectedAt: 5, storageChatId: null, extra: true };
  const foreign = { beatgalerAccountId: 'usr_other', storageChatId: -1009 };
  await withCloud(async (_app, send) => {
    const read = name => fs.readFileSync(path.join(process.env.BEATGALER_STATE_DIR, name), 'utf8');
    const login = () => send('POST', '/auth/login', {
      body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId },
    });
    const before = JSON.parse(read('accounts-data.json'));
    const response = await login();
    assert.equal(response.status, 200, response.data);
    assert.equal(JSON.parse(response.data).user.storage_ready, true);
    const raw = read('accounts-data.json');
    const saved = JSON.parse(raw);
    const createdAt = saved.users[0].storageCreatedAt;
    assert.ok(Number.isSafeInteger(createdAt) && createdAt > 0);
    // Los tres campos conservan su sitio en el registro. Solo se añade la sesión.
    const expected = {
      ...before.users[0], storageChatId: '-1002003004005', storageChatTitle: `composition [BG:${account.id}]`,
      storageCreatedAt: createdAt, planState: saved.users[0].planState, usernameSource: 'beatgaler', // Los dos últimos, de la carga.
    };
    assert.equal(raw, JSON.stringify({ users: [expected], sessions: saved.sessions }, null, 2));
    assert.equal(Object.keys(saved.sessions).length, 1);
    const { linkedAccounts } = JSON.parse(read('cloud-data.json'));
    assert.deepEqual(linkedAccounts.previous, {
      ...own, beatgalerUsername: account.username, telegramUserId: -1002003004005, storageChatId: -1002003004005,
      storageChatTitle: expected.storageChatTitle,
    });
    assert.deepEqual(linkedAccounts.foreign, foreign);
    assert.deepEqual([linkedAccounts[account.beatgalerUserId].storageChatId, linkedAccounts[account.beatgalerUserId].storageLinkedAt],
      [-1002003004005, createdAt]);
    // Con sesión, el vault sale del mismo archivo.
    const headers = { authorization: `Bearer ${JSON.parse(response.data).token}` };
    assert.equal(JSON.parse((await send('POST', '/auth/account', { headers, body: {} })).data).user.storage_ready, true);
    const status = JSON.parse((await send('GET', '/telegram/connect/status', { headers })).data);
    assert.deepEqual([status.telegram_user_id, status.storage_chat_id, status.storage_chat_title, status.storage_ready],
      ['-1002003004005', '-1002003004005', expected.storageChatTitle, true]);
    // El siguiente login lee el archivo y no crea.
    assert.equal((await login()).status, 200);
    assert.equal(sends, 1);
  }, {
    requestTimeoutMs: 15_000,
    prepare() {
      require('../master-storage').createPrivateUserStorageGroup = createMasterDouble({ async send() {
        sends += 1;
        return { botApiChatId: -1002003004005 };
      } });
    },
    restoreState(directory) {
      const file = path.join(directory, 'accounts-data.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      Object.assign(data.users[0], { storageChatId: null, storageChatTitle: null, storageCreatedAt: null });
      fs.writeFileSync(file, JSON.stringify(data));
      fs.writeFileSync(path.join(directory, 'cloud-data.json'), JSON.stringify({ linkedAccounts: { previous: own, foreign } }));
      // withCloud desactiva MASTER justo después.
      const storage = require('../master-storage');
      Object.defineProperty(storage, 'masterStorageReady', { configurable: true, get: () => () => true, set() {} });
    },
  });
});
