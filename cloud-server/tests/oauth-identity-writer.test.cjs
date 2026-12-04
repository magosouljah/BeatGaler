'use strict';

// Alta con Google u OAuth sin handle: si PostgreSQL ya tiene el nombre generado, se prueban otros, hasta 20 (como `main`).
// Un handle de X no se cambia: si es ajeno, el alta falla.

const assert = require('node:assert/strict');
const test = require('node:test');
const { createOAuthIdentityWriter } = require('../oauth-identity-writer');

function writer({ taken }) {
  const asked = [];
  let generated = 0;
  const users = new Map();
  const byId = new Map();
  const save = createOAuthIdentityWriter({
    withIdentityClaim: work => work({
      usernameAvailable: async username => { asked.push(username); return !taken(username); },
      emailAvailable: async () => true,
      sessionStored: async () => true,
    }),
    sessions: { json: true, resolve: async () => null },
    beatGalerUsers: users,
    beatGalerUsersById: byId,
    normalizeEmail: value => String(value || '').trim().toLowerCase(),
    findUserByProvider: () => null,
    uniqueUsername: base => `${base}#${String(++generated).padStart(4, '0')}`,
    normalizeBeatGalerUsername: value => String(value || '').toLowerCase(),
    ensurePlanState: () => {},
    setUserUsername: (user, username) => { user.username = String(username).toLowerCase(); },
    saveIdentity: async () => {},
    LINK_SESSION_INVALID: 'LINK_SESSION_INVALID',
  });
  return { asked, users, save };
}

const google = { id: 'g-1', email: 'golden@example.test', name: 'Golden' };

test('Google: un nombre generado ocupado en PostgreSQL no impide el alta; se prueba el siguiente', async () => {
  const { asked, users, save } = writer({ taken: name => name !== 'golden#0004' });
  const user = await save({}, 'google', google, {});
  assert.equal(user.username, 'golden#0004');
  assert.deepEqual(asked, ['golden#0001', 'golden#0002', 'golden#0003', 'golden#0004']);
  assert.equal(users.get('golden#0004'), user);
});

test('Google: tras 20 nombres ocupados el alta falla sin crear nada', async () => {
  const { asked, users, save } = writer({ taken: () => true });
  await assert.rejects(save({}, 'google', google, {}), /Could not allocate a BeatGaler username/);
  assert.equal(asked.length, 20);
  assert.equal(users.size, 0);
});

test('X: su handle no se cambia por otro; si es ajeno, el alta falla', async () => {
  const { asked, users, save } = writer({ taken: name => name === 'goldenhandle' });
  await assert.rejects(save({}, 'x', { id: 'x-1', username: 'GoldenHandle', name: 'X' }, {}), /belongs to another BeatGaler account/);
  assert.deepEqual(asked, ['goldenhandle']);
  assert.equal(users.size, 0);
});
