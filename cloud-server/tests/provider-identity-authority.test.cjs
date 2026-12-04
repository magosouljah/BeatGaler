'use strict';

const assert = require('node:assert/strict');
const { createProviderIdentityAuthority } = require('../provider-identity-authority');

function fakeDatabase() {
  const users = new Map([
    ['usr_a', { id: 'usr_a', username: 'pepito', username_source: 'x', email: null, password_hash: null, password_salt: null, created_at: new Date('2026-01-01T00:00:00Z') }],
    ['usr_b', { id: 'usr_b', username: 'other#1234', username_source: 'beatgaler', email: null, password_hash: null, password_salt: null, created_at: new Date('2026-01-02T00:00:00Z') }],
  ]);
  const providers = new Map([
    ['x:x-a', { user_id: 'usr_a', provider: 'x', provider_subject: 'x-a', profile: { id: 'x-a', username: 'pepito' } }],
    ['x:x-b', { user_id: 'usr_b', provider: 'x', provider_subject: 'x-b', profile: { id: 'x-b', username: 'other' } }],
  ]);
  const queries = [];

  function providerRow(provider, subject) {
    const p = providers.get(`${provider}:${subject}`);
    if (!p) return null;
    const u = users.get(p.user_id);
    return u ? { ...u, telegram_chat_id: null, vault_title: null, vault_created_at: null, profile: { ...p.profile } } : null;
  }

  const client = {
    async query(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      queries.push([text, params]);
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] };
      if (text.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (text.startsWith('SELECT id,username,username_source,email,password_hash FROM users WHERE id=$1 FOR UPDATE')) {
        const user = users.get(String(params[0]));
        return { rows: user ? [{ ...user }] : [] };
      }
      if (text.startsWith('SELECT id,username,username_source FROM users WHERE id=$1')) {
        const user = users.get(String(params[0]));
        return { rows: user ? [{ id: user.id, username: user.username, username_source: user.username_source }] : [] };
      }
      if (text.startsWith('SELECT provider_subject FROM provider_identities WHERE user_id=$1 AND provider=$2')) {
        const match = [...providers.values()].find(p => p.user_id === String(params[0]) && p.provider === String(params[1]));
        return { rows: match ? [{ provider_subject: match.provider_subject }] : [] };
      }
      if (text.startsWith('SELECT provider FROM provider_identities WHERE user_id=$1 AND provider<>$2')) {
        const match = [...providers.values()].find(p => p.user_id === String(params[0]) && p.provider !== String(params[1]));
        return { rows: match ? [{ provider: match.provider }] : [] };
      }
      if (text.startsWith('DELETE FROM provider_identities WHERE user_id=$1 AND provider=$2')) {
        for (const [key, value] of providers) if (value.user_id === String(params[0]) && value.provider === String(params[1])) providers.delete(key);
        return { rows: [] };
      }
      if (text.includes('FROM provider_identities p') && text.includes('JOIN users u')) {
        const row = providerRow(String(params[0]), String(params[1]));
        return { rows: row ? [row] : [] };
      }
      if (text.startsWith('SELECT id,username,username_source,email,password_hash,password_salt,created_at FROM users')) {
        const handle = String(params[0]).toLowerCase();
        return { rows: [...users.values()].filter(user => String(user.username || '').toLowerCase() === handle).map(user => ({ ...user })) };
      }
      if (text.startsWith("SELECT provider_subject FROM provider_identities WHERE user_id=$1 AND provider='x'")) {
        return { rows: [...providers.values()].filter(p => p.user_id === String(params[0]) && p.provider === 'x').map(p => ({ provider_subject: p.provider_subject })) };
      }
      if (text.startsWith('SELECT id FROM users WHERE lower(username)=lower($1) AND id<>$2')) {
        const candidate = String(params[0]).toLowerCase();
        const except = String(params[1]);
        return { rows: [...users.values()].filter(user => user.id !== except && String(user.username || '').toLowerCase() === candidate).map(user => ({ id: user.id })) };
      }
      if (text.startsWith("UPDATE users SET username=$2,username_source='beatgaler'")) {
        const user = users.get(String(params[0]));
        user.username = String(params[1]);
        user.username_source = 'beatgaler';
        return { rows: [] };
      }
      if (text.startsWith("UPDATE users SET username=$2,username_source='x'")) {
        const user = users.get(String(params[0]));
        user.username = String(params[1]);
        user.username_source = 'x';
        return { rows: [] };
      }
      if (text.startsWith('INSERT INTO users(id,username,username_source,email,password_hash,password_hash_algorithm,password_salt)')) {
        users.set(String(params[0]), { id: String(params[0]), username: String(params[1]), username_source: 'x', email: null,
          password_hash: null, password_salt: null, created_at: new Date() });
        return { rows: [] };
      }
      if (text.startsWith('INSERT INTO provider_identities(id,user_id,provider,provider_subject,profile)')) {
        const provider = { user_id: String(params[1]), provider: 'x', provider_subject: String(params[2]), profile: JSON.parse(String(params[3])) };
        providers.set(`x:${provider.provider_subject}`, provider);
        return { rows: [] };
      }
      if (text.startsWith('UPDATE provider_identities SET profile=')) {
        const p = providers.get(`${params[0]}:${params[1]}`);
        p.profile = { ...(p.profile || {}), ...JSON.parse(String(params[2])) };
        return { rows: [] };
      }
      if (text.startsWith('SELECT 1 FROM auth_sessions AS s WHERE s.session_key_hash=$1 AND s.user_id=$2')) {
        return { rows: (params[0] === 'live-session' && params[1] === 'usr_b') || (params[0] === 'fixture-session' && params[1] === 'usr_a') ? [{}] : [] };
      }
      if (text.startsWith('SELECT id FROM users WHERE lower(email)=lower($1)')) return { rows: [] };
      throw new Error(`Unexpected SQL in test: ${text}`);
    },
    release() {},
  };

  return {
    users,
    providers,
    queries,
    pool: { async connect() { return client; } },
  };
}

(async () => {
  {
    const db = fakeDatabase();
    const bridgeCalls = [];
    const authority = createProviderIdentityAuthority({
      pool: db.pool,
      getBridge: () => ({
        setUsernameByUserId(userId, username, source) { bridgeCalls.push(['rename', userId, username, source]); },
        adoptIdentityUser(input) { bridgeCalls.push(['adopt', input.id, input.username, input.usernameSource, input.providerSubject]); },
      }),
    });

    const result = await authority.prepareX({
      identity: { id: 'x-b', username: 'pepito', name: 'B' },
      registrationOpen: false,
    });

    assert.equal(result.allow, true);
    assert.equal(result.existingUserId, 'usr_b');
    assert.match(db.users.get('usr_a').username, /^pepito#\d{4}$/);
    assert.equal(db.users.get('usr_a').username_source, 'beatgaler');
    assert.equal(db.users.get('usr_b').username, 'pepito');
    assert.equal(db.users.get('usr_b').username_source, 'x');
    assert.equal(db.providers.get('x:x-b').profile.username, 'pepito');
    assert.deepEqual(bridgeCalls[0].slice(0, 2), ['rename', 'usr_a']);
    assert.deepEqual(bridgeCalls[1], ['adopt', 'usr_b', 'pepito', 'x', 'x-b']);
    assert.equal(db.users.has('usr_a'), true);
    assert.equal(db.users.has('usr_b'), true);
    assert.equal(db.queries.some(([sql]) => sql === 'COMMIT'), true);
  }

  {
    const db = fakeDatabase();
    db.users.get('usr_a').username = 'pepito#4321';
    db.users.get('usr_a').username_source = 'beatgaler';
    db.users.get('usr_b').username = 'pepito';
    db.users.get('usr_b').username_source = 'x';
    const calls = [];
    const authority = createProviderIdentityAuthority({ pool: db.pool, getBridge: () => ({
      userIdByUsername: () => 'usr_a',
      setUsernameByUserId(...args) { calls.push(['rename', ...args]); },
      adoptIdentityUser(input) { calls.push(['adopt', input.id]); },
    }) });
    await authority.prepareX({ identity: { id: 'x-b', username: 'pepito' }, registrationOpen: false });
    assert.deepEqual(calls[0], ['rename', 'usr_a', 'pepito#4321', 'beatgaler']);
    assert.deepEqual(calls[1], ['adopt', 'usr_b']);
  }

  {
    const db = fakeDatabase();
    const authority = createProviderIdentityAuthority({ pool: db.pool });
    await assert.rejects(
      authority.prepareX({ identity: { id: 'x-new', username: 'fresh' }, registrationOpen: false }),
      error => error?.code === 'PUBLIC_REGISTRATION_CLOSED',
    );
    assert.equal(db.queries.some(([sql]) => sql === 'ROLLBACK'), true);
  }

  {
    const db = fakeDatabase();
    db.users.get('usr_a').username_source = 'beatgaler';
    const authority = createProviderIdentityAuthority({ pool: db.pool });
    await assert.rejects(authority.prepareX({ identity: { id: 'x-b', username: 'pepito' }, registrationOpen: false }),
      error => error?.code === 'X_HANDLE_NOT_RECLAIMABLE');
    assert.equal(db.users.get('usr_a').username, 'pepito');
  }

  {
    const db = fakeDatabase();
    const bridgeCalls = [];
    const authority = createProviderIdentityAuthority({ pool: db.pool, getBridge: () => ({
      setUsernameByUserId(...args) { bridgeCalls.push(['rename', ...args]); },
      adoptIdentityUser(input) { bridgeCalls.push(['adopt', input.id, input.providerSubject]); },
    }) });
    const result = await authority.prepareX({ identity: { id: 'x-new', username: 'pepito' }, registrationOpen: true });
    assert.equal(result.created, true);
    assert.match(db.users.get('usr_a').username, /^pepito#\d{4}$/);
    const b = db.providers.get('x:x-new');
    assert.match(b.user_id, /^usr_[0-9a-f]{24}$/);
    assert.equal(db.users.get(b.user_id).username, 'pepito');
    assert.equal(bridgeCalls[0][0], 'rename');
    assert.deepEqual(bridgeCalls[1], ['adopt', b.user_id, 'x-new']);
    assert.equal(db.queries.filter(([sql]) => sql === 'COMMIT').length, 1);
    const retry = await authority.prepareX({ identity: { id: 'x-new', username: 'pepito' }, registrationOpen: true });
    assert.equal(retry.created, false);
    assert.equal(retry.existingUserId, b.user_id);
    assert.equal(db.users.size, 3);
  }

  {
    const db = fakeDatabase();
    db.providers.delete('x:x-b');
    const authority = createProviderIdentityAuthority({ pool: db.pool, getBridge: () => ({
      setUsernameByUserId() {}, adoptIdentityUser() {},
    }) });
    // X126: sin la sesión iniciadora viva no se confirma nada, y la sesión se lee con el usuario ya bloqueado.
    for (const linkSessionHash of [undefined, null, 'revoked-session']) {
      const withBridge = fakeDatabase();
      withBridge.providers.delete('x:x-b');
      await assert.rejects(createProviderIdentityAuthority({ pool: withBridge.pool, getBridge: () => ({
        setUsernameByUserId() {}, adoptIdentityUser() { assert.fail('no debe adoptar la identidad'); },
      }) }).prepareX({ identity: { id: 'x-new', username: 'newhandle' }, linkUserId: 'usr_b', linkSessionHash }),
      { code: 'OAUTH_LINK_SESSION_INVALID' });
      const texts = withBridge.queries.map(([text]) => text);
      assert.equal(texts.at(-1), 'ROLLBACK');
      assert.equal(texts.some(text => /^(COMMIT|INSERT|UPDATE)/.test(text)), false);
      assert.ok(texts.findIndex(text => text.endsWith('WHERE id=$1 FOR UPDATE')) < texts.findIndex(text => text.startsWith('SELECT 1 FROM auth_sessions')));
      assert.equal(withBridge.providers.has('x:x-new'), false);
    }
    // Tampoco se modifica una cuenta que ya tiene ese X vinculado.
    const relinked = fakeDatabase();
    await assert.rejects(createProviderIdentityAuthority({ pool: relinked.pool, getBridge: () => ({
      setUsernameByUserId() {}, adoptIdentityUser() { assert.fail('no debe adoptar la identidad'); },
    }) }).prepareX({ identity: { id: 'x-b', username: 'newhandle' }, linkUserId: 'usr_b', linkSessionHash: 'revoked-session' }),
    { code: 'OAUTH_LINK_SESSION_INVALID' });
    assert.equal(relinked.queries.some(([text]) => /^(COMMIT|INSERT|UPDATE)/.test(text)), false);
    const result = await authority.prepareX({ identity: { id: 'x-new', username: 'pepito' }, linkUserId: 'usr_b',
      linkSessionHash: 'live-session', registrationOpen: false });
    assert.equal(result.created, true);
    assert.equal(result.existingUserId, 'usr_b');
    assert.equal(db.providers.get('x:x-new').user_id, 'usr_b');
    assert.equal(db.users.get('usr_b').username, 'pepito');
    assert.equal(db.users.size, 2);
  }

  {
    const db = fakeDatabase();
    const authority = createProviderIdentityAuthority({ pool: db.pool, getBridge: () => ({
      setUsernameByUserId() {}, adoptIdentityUser() {},
    }) });
    const first = await authority.prepareX({ identity: { id: 'x-fresh', username: 'fresh' }, registrationOpen: true });
    const second = await authority.prepareX({ identity: { id: 'x-fresh', username: 'fresh' }, registrationOpen: true });
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(first.existingUserId, second.existingUserId);
    assert.equal(db.providers.get('x:x-fresh').user_id, first.existingUserId);
    assert.equal(db.users.size, 3);
  }

  {
    const db = fakeDatabase();
    const bridgeCalls = [];
    let flushes = 0;
    const authority = createProviderIdentityAuthority({
      pool: db.pool,
      getBridge: () => ({ disconnectProviderByUserId(...args) { bridgeCalls.push(args); } }),
      flushAuthority: async () => { flushes += 1; },
    });
    await assert.rejects(authority.prepareDisconnect({ sessionHash: 'fixture-session', provider: 'x', userId: 'usr_a' }),
      error => error?.code === 'LAST_SIGNIN_METHOD_REQUIRED');
    assert.equal(db.providers.has('x:x-a'), true);
    db.providers.set('google:g-a', { user_id: 'usr_a', provider: 'google', provider_subject: 'g-a' });
    const result = await authority.prepareDisconnect({ sessionHash: 'fixture-session', provider: 'x', userId: 'usr_a' });
    assert.equal(result.connected, true);
    assert.equal(db.providers.has('x:x-a'), false);
    assert.match(db.users.get('usr_a').username, /^pepito#\d{4}$/);
    assert.deepEqual(bridgeCalls[0], ['usr_a', 'x', db.users.get('usr_a').username]);
    assert.equal(flushes, 3);
    await authority.prepareDisconnect({ sessionHash: 'fixture-session', provider: 'x', userId: 'usr_a' });
    assert.equal(bridgeCalls.length, 2);
  }

  console.log('provider-identity-authority tests: PASS');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
