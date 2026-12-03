'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

test('the composed Cloud uses the bound authority vault and fails closed when the vault is missing', async () => {
  await withCloud(async (_app, send, memory) => {
    const login = () => send('POST', '/auth/login', { headers: { 'x-beatgaler-client': 'web' },
      body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId } });
    const initial = await login();
    assert.equal(initial.status, 200, initial.data);
    assert.equal(JSON.parse(initial.data).user.storage_ready, true);
    memory.seed.vault(account.id, { chatId: 'malformed', title: 'Invalid binding' });
    const rejected = await login();
    assert.equal(rejected.status, 503, rejected.data);
    assert.equal(rejected.headers['set-cookie'], undefined);
    assert.equal(JSON.parse(rejected.data).token, undefined);
    assert.equal((await memory.authority.port.vaults.read(account.id)).telegram_chat_id, 'malformed');
    assert.equal((await send('GET', '/healthz')).status, 200);
  });
});
