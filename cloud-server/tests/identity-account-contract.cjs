'use strict';

// E5 · P8-A. Common suite of the `sessions` + `sessions.accounts` port (contract §10). It runs against the memory
// adapter now (identity-account-memory.test.cjs) and against PostgreSQL in P9-B, with the same cases.
//
// A fixture from `create({ pending })` gives: `port` ({ sessions, accounts }), `reopen()` (another port over the same stored
// data: restart or second writer), `seed.{user,installation,vault,capability}`, `capabilityStatus(id)` and `locks`.
// The memory adapter has no locks (`locks: false`): this suite proves results, isolation, revocation, tombstones, secrets
// and no loss, NOT lock order, waits or races. Those stay with the PostgreSQL probes and P9-B.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { sha256String } = require('../auth-helpers');

const SESSION_PORT_METHODS = Object.freeze(['resolve', 'issue', 'revoke', 'revokeAll', 'list']);
const ACCOUNT_PORT_METHODS = Object.freeze([
  'loginCandidate', 'profile', 'providerCandidate', 'prepareProvider', 'permitProviderLink', 'completeProvider',
  'disconnectProvider', 'changePassword', 'requestReset', 'resetPassword', 'requestVerification', 'verifyEmail',
  'startEmailChange', 'resendEmailChange', 'confirmEmailChange', 'issueReauth', 'inspectMfa', 'enableMfa', 'disableMfa',
  'regenerateRecovery', 'notices', 'exportAccount', 'deleteAccount', 'register', 'signupGate', 'verifySignup',
  'resendSignup', 'signupStatus', 'claimSignup', 'finishSignup', 'failSignup', 'claimDelivery', 'completeDelivery',
  'cleanup',
]);
// Methods without port cases yet, and why. Their rules are proven today by their own module tests with doubles.
const PENDING = Object.freeze({
  P3: ['providerCandidate', 'prepareProvider', 'completeProvider', 'disconnectProvider'],
  P4: ['register', 'signupGate', 'verifySignup', 'resendSignup', 'signupStatus', 'claimSignup', 'finishSignup',
    'failSignup'],
  // P2-A/B/C exist; their port inputs (prepared delivery, RAM setup, keyring, OAuth epoch) are fixed by the P9-B composition.
  'P9-B': ['permitProviderLink', 'requestReset', 'resetPassword', 'requestVerification', 'verifyEmail',
    'startEmailChange', 'resendEmailChange', 'confirmEmailChange', 'inspectMfa', 'enableMfa', 'disableMfa',
    'regenerateRecovery', 'claimDelivery', 'completeDelivery', 'cleanup'],
});
const PENDING_METHODS = Object.freeze(Object.values(PENDING).flat());

const password = label => ({ hash: sha256String(`hash:${label}`).repeat(2), salt: sha256String(`salt:${label}`).slice(0, 32),
  algorithm: 'scrypt-v1' });
const hashOf = token => sha256String(token);
const freshHash = () => sha256String(randomBytes(16).toString('hex'));
const code = expected => error => error?.code === expected;
const id = prefix => `${prefix}-${randomBytes(6).toString('hex')}`;

async function signIn(port, email, sessionLabel = '') {
  const candidate = await port.accounts.loginCandidate(email);
  assert.ok(candidate, `candidate for ${email}${sessionLabel}`);
  const proof = { kind: 'password', userId: candidate.userId, generation: candidate.generation };
  const token = await port.sessions.issue({ userId: candidate.userId, proof });
  return { userId: candidate.userId, sessionHash: hashOf(token), proof };
}

async function account(f, label, options = {}) {
  const email = `${label}-${randomBytes(4).toString('hex')}@example.test`;
  const userId = f.seed.user({ username: label, email, password: password(label), ...options });
  return { userId, email };
}

async function permit(port, actor) {
  const candidate = await port.accounts.loginCandidate((await port.accounts.profile(actor)).user.email);
  const proof = { kind: 'password', userId: actor.userId, sessionHash: actor.sessionHash, generation: candidate.generation,
    factorId: null, recoveryHash: null };
  const { reauth_token: token } = await port.accounts.issueReauth({ actor, proof });
  return { ...actor, permitHash: hashOf(token) };
}

// Each case lists the port methods it exercises; the surface case checks that every method is either covered or PENDING.
const CASES = [];
const covers = (methods, name, body) => CASES.push({ methods, name, body });

covers(['issue', 'resolve', 'list', 'loginCandidate', 'profile'], 'a password proof issues a live session with its installation and vault', async f => {
  const { userId, email } = await account(f, 'issuer');
  f.seed.installation(userId, 'install-issuer');
  f.seed.vault(userId, { chatId: -1001234, title: 'Vault issuer' });
  const actor = await signIn(f.port, email);
  const candidate = await f.port.accounts.loginCandidate(email);
  const token = await f.port.sessions.issue({ userId, proof: actor.proof, installationId: 'install-issuer' });
  const row = await f.port.sessions.resolve(hashOf(token));
  assert.equal(row.user_id, userId);
  assert.equal(row.installation_id, 'install-issuer');
  assert.ok(row.installation_linked_at);
  assert.equal(String(row.vault_chat_id), '-1001234');
  assert.equal(row.vault_title, 'Vault issuer');
  assert.equal((await f.port.sessions.resolve(actor.sessionHash)).installation_id, null);
  const listed = await f.port.sessions.list(userId);
  assert.deepEqual(listed.map(item => item.session_key_hash).sort(), [actor.sessionHash, hashOf(token)].sort());
  assert.ok(listed.every(item => item.last_seen_at && 'installation_id' in item));
  assert.equal(candidate.hash, password('issuer').hash);
  const profile = await f.port.accounts.profile(actor);
  assert.equal(profile.user.hasPassword, true);
  assert.equal(profile.vault.title, 'Vault issuer');
  assert.equal(JSON.stringify(profile).includes(password('issuer').hash), false, 'profile carries no secret');
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof, installationId: 'install-free' }),
    code('INSTALLATION_NOT_AUTHORIZED'));
});

covers(['revoke', 'resolve', 'issue'], 'an actor never ends or reads a session of another account', async f => {
  const a = await account(f, 'owner-a');
  const b = await account(f, 'owner-b');
  const actorA = await signIn(f.port, a.email);
  const actorB = await signIn(f.port, b.email);
  assert.equal(await f.port.sessions.revoke({ actor: actorB, target: actorA.sessionHash }), 0);
  assert.ok(await f.port.sessions.resolve(actorA.sessionHash));
  await assert.rejects(f.port.accounts.profile({ userId: b.userId, sessionHash: actorA.sessionHash }), code('SESSION_INVALID'));
  await assert.rejects(f.port.sessions.issue({ userId: b.userId, proof: actorA.proof }), code('IDENTITY_PROOF_INVALID'));
});

covers(['revoke'], 'revoking one session ends only it, its permits and its capabilities', async f => {
  const { userId, email } = await account(f, 'revoker');
  const actor = await signIn(f.port, email);
  const target = await signIn(f.port, email);
  const targetPermit = await permit(f.port, target);
  const mine = f.seed.capability(userId, actor.sessionHash);
  const theirs = f.seed.capability(userId, target.sessionHash);
  assert.equal(await f.port.sessions.revoke({ actor, target: target.sessionHash }), 1);
  assert.equal(await f.port.sessions.resolve(target.sessionHash), null);
  assert.ok(await f.port.sessions.resolve(actor.sessionHash));
  assert.equal(f.capabilityStatus(theirs), 'REVOKED');
  assert.equal(f.capabilityStatus(mine), 'ACTIVE');
  await assert.rejects(f.port.accounts.exportAccount({ actor: targetPermit, receiptId: id('receipt') }), code('SESSION_INVALID'));
  assert.equal(await f.port.sessions.revoke({ actor, target: target.sessionHash }), 0, 'repeat');
  assert.equal(await f.port.sessions.revoke({ actor, target: actor.sessionHash }), 1, 'logout');
  assert.equal(await f.port.sessions.revoke({ actor, target: actor.sessionHash }), 0, 'repeated logout');
});

covers(['revokeAll', 'issue'], 'closing every session bumps G: proofs taken before cannot issue (A→B→A)', async f => {
  const { userId, email } = await account(f, 'closer');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const stale = (await signIn(f.port, email)).proof;
  const cap = f.seed.capability(userId, other.sessionHash);
  assert.equal(await f.port.sessions.revokeAll({ actor }), 3);
  for (const hash of [actor.sessionHash, other.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.equal(f.capabilityStatus(cap), 'REVOKED');
  await assert.rejects(f.port.sessions.issue({ userId, proof: stale }), code('IDENTITY_PROOF_INVALID'));
  await assert.rejects(f.port.sessions.revokeAll({ actor }), code('SESSION_INVALID'));
});

covers(['changePassword', 'notices', 'loginCandidate'], 'a password change rotates only the actor session and keeps the others (D-F)', async f => {
  const { userId, email } = await account(f, 'changer');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const mine = f.seed.capability(userId, actor.sessionHash);
  const theirs = f.seed.capability(userId, other.sessionHash);
  const before = await f.port.sessions.resolve(actor.sessionHash);
  const replacementHash = freshHash();
  const result = await f.port.accounts.changePassword({ actor, proof: actor.proof, email, password: password('second'),
    replacementHash, noticeId: id('notice') });
  assert.equal(result.sessionHash, replacementHash);
  assert.equal(new Date(result.expiresAt).getTime(), new Date(before.expires_at).getTime());
  assert.equal(await f.port.sessions.resolve(actor.sessionHash), null);
  assert.ok(await f.port.sessions.resolve(replacementHash));
  assert.ok(await f.port.sessions.resolve(other.sessionHash));
  assert.equal(f.capabilityStatus(mine), 'REVOKED');
  assert.equal(f.capabilityStatus(theirs), 'ACTIVE');
  assert.equal((await f.port.accounts.loginCandidate(email)).hash, password('second').hash);
  await assert.rejects(f.port.sessions.issue({ userId, proof: other.proof }), code('IDENTITY_PROOF_INVALID'));
  const notices = await f.port.accounts.notices({ userId, sessionHash: replacementHash });
  assert.deepEqual(notices.map(item => item.type), ['password_changed']);
});

covers(['changePassword'], 'a rejected command changes nothing', async f => {
  const { email } = await account(f, 'rejected');
  const actor = await signIn(f.port, email);
  const stale = { ...actor.proof, generation: String(Number(actor.proof.generation) + 7) };
  await assert.rejects(f.port.accounts.changePassword({ actor, proof: stale, email, password: password('never'),
    replacementHash: freshHash(), noticeId: id('notice') }), code('IDENTITY_PROOF_INVALID'));
  assert.ok(await f.port.sessions.resolve(actor.sessionHash));
  assert.equal((await f.port.accounts.loginCandidate(email)).hash, password('rejected').hash);
  assert.deepEqual(await f.port.accounts.notices(actor), []);
  // Fails at its last write (the notice id is taken): the bump, the password and the rotation roll back with it.
  const peer = await account(f, 'peer');
  const peerActor = await signIn(f.port, peer.email);
  const taken = id('notice');
  await f.port.accounts.changePassword({ actor: peerActor, proof: peerActor.proof, email: peer.email,
    password: password('peer-2'), replacementHash: freshHash(), noticeId: taken });
  await assert.rejects(f.port.accounts.changePassword({ actor, proof: actor.proof, email, password: password('never'),
    replacementHash: freshHash(), noticeId: taken }));
  assert.ok(await f.port.sessions.resolve(actor.sessionHash));
  assert.equal((await f.port.accounts.loginCandidate(email)).hash, password('rejected').hash);
  assert.ok(await f.port.sessions.issue({ userId: actor.userId, proof: actor.proof }), 'G did not move');
  const unverified = await account(f, 'unverified', { verified: false });
  const other = await signIn(f.port, unverified.email);
  await assert.rejects(f.port.accounts.changePassword({ actor: other, proof: other.proof, email: unverified.email,
    password: password('never'), replacementHash: freshHash(), noticeId: id('notice') }), code('EMAIL_VERIFICATION_REQUIRED'));
});

covers(['issueReauth', 'exportAccount', 'notices'], 'export spends one permit of the same session and shows no secret', async f => {
  const { userId, email } = await account(f, 'exporter');
  f.seed.installation(userId, 'install-exporter');
  f.seed.vault(userId, { chatId: -100777, title: 'Vault exporter' });
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const granted = await permit(f.port, actor);
  await assert.rejects(f.port.accounts.exportAccount({ actor: { ...other, permitHash: granted.permitHash },
    receiptId: id('receipt') }), code('REAUTH_REQUIRED'));
  const receiptId = id('receipt');
  const exported = await f.port.accounts.exportAccount({ actor: granted, receiptId });
  assert.equal(exported.receipt_id, receiptId);
  assert.equal(exported.export.account.id, userId);
  assert.deepEqual(exported.export.linked_installations, [{ installation_id: 'install-exporter',
    storage_chat_id: -100777, storage_chat_title: 'Vault exporter' }]);
  const text = JSON.stringify(exported);
  for (const secret of [password('exporter').hash, password('exporter').salt, granted.permitHash, actor.sessionHash]) {
    assert.equal(text.includes(secret), false, 'no secret in the export');
  }
  await assert.rejects(f.port.accounts.exportAccount({ actor: granted, receiptId: id('receipt') }), code('REAUTH_REQUIRED'));
  assert.deepEqual((await f.port.accounts.notices(actor)).map(item => item.type), ['account_exported']);
});

covers(['deleteAccount', 'issueReauth'], 'deleting the account leaves a tombstone that closes everything', async f => {
  const { userId, email } = await account(f, 'deleted');
  f.seed.installation(userId, 'install-deleted');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const stale = (await signIn(f.port, email)).proof;
  const cap = f.seed.capability(userId, other.sessionHash);
  const granted = await permit(f.port, actor);
  const receiptId = id('receipt');
  const deleted = await f.port.accounts.deleteAccount({ actor: granted, receiptId, retentionDays: 30 });
  assert.equal(deleted.receipt.id, receiptId);
  assert.equal(deleted.receipt.retention_days, 30);
  for (const hash of [actor.sessionHash, other.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.deepEqual(await f.port.sessions.list(userId), []);
  assert.equal(await f.port.accounts.loginCandidate(email), null);
  assert.equal(f.capabilityStatus(cap), 'REVOKED');
  await assert.rejects(f.port.sessions.issue({ userId, proof: stale }), code('IDENTITY_PROOF_INVALID'));
  await assert.rejects(f.port.accounts.notices(actor), code('SESSION_INVALID'));
  await assert.rejects(f.port.accounts.deleteAccount({ actor: granted, receiptId: id('receipt'), retentionDays: 30 }),
    code('SESSION_INVALID'));
  const survivor = await account(f, 'survivor');
  assert.ok(await signIn(f.port, survivor.email), 'other accounts keep working');
});

covers(['issue', 'resolve', 'changePassword'], 'committed writes survive a restart and a second writer sees them', async f => {
  const { userId, email } = await account(f, 'durable');
  const actor = await signIn(f.port, email);
  const second = f.reopen();
  assert.equal((await second.sessions.resolve(actor.sessionHash)).user_id, userId);
  const replacementHash = freshHash();
  await second.accounts.changePassword({ actor, proof: actor.proof, email, password: password('durable-2'),
    replacementHash, noticeId: id('notice') });
  assert.ok(await f.port.sessions.resolve(replacementHash), 'the first writer sees it');
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof }), code('IDENTITY_PROOF_INVALID'));
  const restarted = f.reopen();
  assert.equal((await restarted.accounts.loginCandidate(email)).hash, password('durable-2').hash);
  assert.deepEqual((await restarted.accounts.notices({ userId, sessionHash: replacementHash })).map(n => n.type),
    ['password_changed']);
});

function defineAccountContract({ name, create }) {
  describe(`sessions.accounts contract · ${name}`, () => {
    test('the port is complete and every method is covered or declared PENDING', () => {
      const f = create({ pending: PENDING_METHODS });
      assert.deepEqual(Object.keys(f.port.sessions).sort(), [...SESSION_PORT_METHODS].sort());
      assert.deepEqual(Object.keys(f.port.accounts).sort(), [...ACCOUNT_PORT_METHODS].sort());
      for (const group of [f.port.sessions, f.port.accounts]) {
        for (const method of Object.values(group)) assert.equal(typeof method, 'function');
      }
      const covered = new Set(CASES.flatMap(item => item.methods));
      for (const method of [...SESSION_PORT_METHODS, ...ACCOUNT_PORT_METHODS]) {
        assert.ok(covered.has(method) !== PENDING_METHODS.includes(method), `${method}: covered xor pending`);
      }
      assert.equal(typeof f.locks, 'boolean');
    });
    for (const { name: caseName, body } of CASES) test(caseName, () => body(create({ pending: PENDING_METHODS })));
  });
}

module.exports = { ACCOUNT_PORT_METHODS, SESSION_PORT_METHODS, PENDING, PENDING_METHODS, defineAccountContract };
