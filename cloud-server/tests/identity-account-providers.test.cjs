'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIdentityAccountProviders } = require('../identity-account-providers');

const epoch = '1'.repeat(32);
const flow = {
  id: 'flow', clientKind: 'web', provider: 'x', purpose: 'login', installationId: 'installation',
  authorityEpoch: epoch, startSnapshot: '10:20:15', registrationOpen: true,
  assertCurrent() {}, assertDeliverable() {},
};
const raw = { data: { id: '123', username: 'recycled' }, access_token: 'discard', refresh_token: 'discard' };

function setup() {
  const state = {
    users: {
      target: { id: 'target', username: 'old', generation: '1', provisionalId: null, email: null },
      former: { id: 'former', username: 'recycled', generation: '1', provisionalId: null, usernameSource: 'x', xSubject: '987' },
    },
    link: { userId: 'target', provider: 'x', subject: '123' }, installation: { userId: 'target' },
    session: null, permit: true, notices: [],
  };
  const events = [];
  const controls = { epoch, ownsLock: true, visible: true, failCommit: false };
  const result = rows => ({ rows, rowCount: rows.length });
  function byName(data, name) { return Object.values(data.users).find(user => user.username === name) ?? null; }
  const store = {
    readCandidate: ({ targetId, subject, provisionalId }) => {
      const user = state.users[targetId ?? (state.link?.subject === subject ? state.link.userId : '')]
        ?? Object.values(state.users).find(row => row.provisionalId === provisionalId);
      return user && { userId: user.id, generation: user.generation, deleted: user.deleted };
    },
    async run(work, { beforeCommit } = {}) {
      const data = structuredClone(state);
      const tx = { data, async query(sql, values = []) {
        if (sql.includes('hashtext')) return result(values[0].map((_, hash) => ({ hash })));
        if (sql.includes('pg_advisory_xact_lock')) return result([{}]);
        if (sql.includes('FOR NO KEY UPDATE') || sql.includes('FOR UPDATE') || sql.includes('FOR SHARE')) {
          events.push(`${sql.includes('FOR SHARE') ? 'share' : 'lock'}:${values[0]}`);
          controls.onLock?.(data);
          return result(data.users[values[0]] ? [{}] : []);
        }
        if (sql.includes('pg_stat_clear_snapshot')) return result([{}]);
        if (sql.includes('pg_stat_activity')) {
          // Possession is only checked by a statement that joins the exact, granted, exclusive lock by PID.
          const checksPossession = ['JOIN pg_locks l ON l.pid = a.pid', "l.mode = 'ExclusiveLock'", 'l.granted']
            .every(part => sql.includes(part));
          const valid = values[0] === `beatgaler-single-cloud-guard:${controls.epoch}`
            && (!checksPossession || controls.ownsLock);
          return result([{ valid }]);
        }
        if (sql.includes('pg_visible_in_snapshot')) {
          const user = data.users[values[0]];
          return result(user && !user.deleted && user.provisionalId === null && user.generation === values[1]
            && (values[2] === null || controls.visible) ? [{}] : []);
        }
        if (sql.includes('FROM auth_sessions s')) {
          return result(data.session?.sessionHash === values[1] && data.session?.userId === values[0]
            ? [{ installation_id: data.session.installationId }] : []);
        }
        if (sql.includes('DELETE FROM account_tokens')) {
          const had = data.permit;
          data.permit = false;
          return result(had ? [{ method: 'password' }] : []);
        }
        if (sql.includes('INSERT INTO account_notices')) {
          data.notices.push(values[2]);
          return result([{}]);
        }
        if (sql.includes('DELETE FROM account_notices')) return result([]);
        assert.fail('Unexpected provider test query');
      } };
      const outcome = await work(tx);
      beforeCommit?.();
      if (controls.failCommit) throw new Error('commit rejected');
      Object.assign(state, data);
      return outcome;
    },
    readProviderSet: ({ data }, input) => ({
      target: structuredClone(data.users[input.targetId] ?? null),
      owner: data.link?.subject === input.subject ? { id: data.link.userId } : null,
      nameOwner: structuredClone(byName(data, input.name)),
      emailOwner: null, provisional: null,
      targetSubject: data.link?.userId === input.targetId ? data.link.subject : null,
      vaultReady: true,
    }),
    nameOwner: ({ data }, name) => structuredClone(byName(data, name)),
    lockInstallation: ({ data }) => data.installation,
    now: () => 100,
    insertProvisional({ data }, user) {
      const row = { ...user, generation: '1', username: null, email: null };
      data.users[row.id] = row;
      return row;
    },
    renewReservation() {},
    writeName({ data }, id, username, usernameSource) {
      Object.assign(data.users[id], { username, usernameSource });
    },
    completeIdentity({ data }, id, patch) {
      if (patch.username) Object.assign(data.users[id], { username: patch.username, usernameSource: patch.usernameSource });
      if (patch.email) data.users[id].email = patch.email;
      if (patch.clearProvisional) data.users[id].provisionalId = null;
    },
    clearEmailProofs() {},
    writeProvider: ({ data }, link) => { data.link = link; },
    bindInstallation: ({ data }, { userId }) => { data.installation = { userId }; },
    insertSession: ({ data }, session) => { data.session = session; },
    associateSession() {},
    generation: ({ data }, id) => data.users[id].generation,
    readDisconnectSet: ({ data }) => ({ subject: data.link?.subject, username: data.users.target.username,
      usernameSource: data.users.target.usernameSource, passwordUsable: true, emailVerified: !!data.users.target.emailVerified }),
    removeProvider: ({ data }) => { data.link = null; },
  };
  const service = createIdentityAccountProviders({ store, createUserId: () => 'new-user', async bump(tx, id, consume) {
    await consume?.();
    tx.data.users[id].generation = String(Number(tx.data.users[id].generation) + 1);
  } });
  const candidate = (overrides = flow) => service.providerCandidate({ provider: overrides.provider, raw, flow: overrides });
  const complete = async (overrides = flow, proof) => service.completeProvider({
    candidate: proof ?? await candidate(overrides), flow: overrides, sessionHash: 'new-session',
  });
  return { state, controls, events, service, candidate, complete };
}

test('Google requires mailbox verification and stores only projected provider data', async () => {
  const h = setup();
  const google = { ...flow, provider: 'google' };
  const identity = { sub: '123', email: 'Person@Example.test', access_token: 'discard', refresh_token: 'discard' };
  const read = email_verified => h.service.providerCandidate({
    provider: 'google', flow: google, raw: { ...identity, email_verified },
  });
  await assert.rejects(read(false), { code: 'GOOGLE_EMAIL_NOT_VERIFIED' }, 'P3 Google email_verified');
  h.state.link.provider = 'google';
  await h.complete(google, await read(true));
  assert.equal(h.state.users.target.email, 'person@example.test');
  assert.equal(h.state.users.target.emailVerified, undefined);
  assert.deepEqual(h.state.link.profile, { id: '123', email: identity.email, email_verified: true, profileSyncedAt: 100 });
});

test('X transfers only at completion and rolls back rejected completion', async () => {
  const h = setup();
  h.state.link = null;
  h.state.installation = { token: 'oauth:flow', until: 200 };
  const proof = await h.service.prepareProvider({ candidate: await h.candidate(), flow });
  assert.equal(h.state.users.former.username, 'recycled', 'P3 no effect before completion');
  assert.equal(h.state.users['new-user'].username, null);
  assert.equal(h.state.link, null);
  h.controls.failCommit = true;
  await assert.rejects(h.complete(flow, proof), /commit rejected/);
  assert.equal(h.state.users.former.username, 'recycled');
  assert.equal(h.state.session, null);
  h.controls.failCommit = false;
  await h.complete(flow, proof);
  assert.match(h.state.users.former.username, /^recycled#\d{4}$/);
  assert.equal(h.state.users['new-user'].provisionalId, null);
  assert.deepEqual(h.state.link.profile, { id: '123', username: 'recycled', profileSyncedAt: 100 });
  assert.equal(h.state.session.userId, 'new-user');
});

test('a new Google account gets a BeatGaler handle from its email, as in main; a taken handle moves its suffix', async () => {
  const h = setup();
  h.state.link = null;
  h.state.installation = { token: 'oauth:flow', until: 200 };
  const google = { ...flow, provider: 'google' };
  const identity = { sub: 'g-1', email: 'Person.Name+tag@Example.test', email_verified: true };
  const candidate = await h.service.providerCandidate({ provider: 'google', flow: google, raw: identity });
  const proof = await h.service.prepareProvider({ candidate, flow: google });
  assert.equal(h.state.users['new-user'].username, null, 'nothing is named before completion');
  // The first handle it would try is already taken: completion must not reuse it.
  const first = structuredClone(h.state);
  await h.complete(google, proof);
  const taken = h.state.users['new-user'].username;
  assert.match(taken, /^person.nametag#\d{4}$/);
  assert.equal(h.state.users['new-user'].usernameSource, 'beatgaler');
  Object.assign(h.state, first);
  h.state.users.other = { id: 'other', username: taken, generation: '1', provisionalId: null };
  await h.complete(google, proof);
  const moved = h.state.users['new-user'].username;
  assert.match(moved, /^person.nametag#\d{4}$/);
  assert.notEqual(moved, taken);
});

test('ownership set is read again after locks including prior absence', async () => {
  const h = setup();
  h.state.users.former.username = 'different';
  h.controls.onLock = data => { data.users.former.username = 'recycled'; };
  await assert.rejects(h.complete(), { code: 'IDENTITY_TX_UNAVAILABLE' }, 'P3 reread complete owner set');
  assert.equal(h.events.filter(event => event === 'lock:target').length, 3);
  assert.equal(h.state.session, null);
});

test('X cannot transfer the name of a tombstoned user', async () => {
  const h = setup();
  h.state.users.former.deleted = true;
  await assert.rejects(h.complete(), { code: 'X_HANDLE_NOT_RECLAIMABLE' }, 'P3 tombstone owner stays');
  assert.equal(h.state.users.former.username, 'recycled');
});

test('public provider completion checks snapshot, candidate generation and authority possession', async () => {
  const h = setup();
  h.controls.visible = false;
  await assert.rejects(h.complete(), { code: 'IDENTITY_PROOF_INVALID' }, 'P3 snapshot visibility');
  h.controls.visible = true;
  h.controls.epoch = '2'.repeat(32);
  await assert.rejects(h.complete(), { code: 'OAUTH_EPOCH_INVALID' }, 'P3 epoch equality');
  h.controls.epoch = epoch;
  h.controls.ownsLock = false;
  await assert.rejects(h.complete(), { code: 'OAUTH_EPOCH_INVALID' }, 'P3 epoch lock possession');
  h.controls.ownsLock = true;
  const stale = await h.candidate();
  h.state.users.target.generation = '2';
  await assert.rejects(h.complete(flow, stale), { code: 'IDENTITY_PROOF_INVALID' }, 'P3 candidate generation');
  await assert.rejects(h.candidate({ ...flow, clientKind: 'desktop' }), { code: 'OAUTH_FLOW_INVALID' }, 'P3 web only');
  assert.equal(h.state.session, null);
  assert.ok(await h.complete());
});

test('disconnect protects the last usable method and spends a permit only on success', async () => {
  const h = setup();
  await h.complete();
  const actor = { userId: 'target', sessionHash: 'new-session', permitHash: 'permit' };
  const disconnect = () => h.service.disconnect({ provider: 'x', actor, receiptId: 'notice' });
  await assert.rejects(disconnect(), { code: 'LAST_SIGNIN_METHOD_REQUIRED' }, 'P3 last usable method');
  assert.equal(h.state.permit, true);
  h.state.users.target.emailVerified = true;
  assert.equal((await disconnect()).connected, true);
  assert.equal(h.state.link, null);
  assert.equal(h.state.users.target.generation, '2');
  assert.deepEqual(h.state.notices, ['provider_disconnected']);
});

test('linking requires the initiating live session and its generation, without a bump', async () => {
  const h = setup();
  h.state.link = null;
  h.state.session = { sessionHash: 'initiator', userId: 'target', installationId: 'installation' };
  const link = { ...flow, purpose: 'link', userId: 'target', generation: '1', sessionHash: 'initiator' };
  const candidate = await h.candidate(link);
  await assert.rejects(h.complete({ ...link, generation: '0' }, candidate), { code: 'IDENTITY_PROOF_INVALID' }, 'P3 link generation');
  h.state.session = null;
  await assert.rejects(h.complete(link, candidate), { code: 'SESSION_INVALID' }, 'P3 link session');
  assert.equal(h.state.link, null);
  h.state.session = { sessionHash: 'initiator', userId: 'target', installationId: 'installation' };
  const result = await h.complete(link, candidate);
  assert.equal(result.sessionHash, 'initiator');
  assert.deepEqual([h.state.link.userId, h.state.link.subject], ['target', '123']);
  assert.equal(h.state.users.target.generation, '1');
  assert.match(h.state.users.former.username, /^recycled#\d{4}$/);
});

test('disconnect of a missing link spends the permit once', async () => {
  const h = setup();
  h.state.link = null;
  h.state.session = { sessionHash: 'live', userId: 'target', installationId: 'installation' };
  const actor = { userId: 'target', sessionHash: 'live', permitHash: 'permit' };
  assert.deepEqual(await h.service.disconnect({ provider: 'x', actor, receiptId: 'notice' }), { ok: true, connected: false });
  await assert.rejects(h.service.disconnect({ provider: 'x', actor, receiptId: 'notice' }), { code: 'REAUTH_REQUIRED' });
  assert.equal(h.state.users.target.generation, '1');
  assert.deepEqual(h.state.notices, []);
});
