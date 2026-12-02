'use strict';

// E5 · P8-A/P9-B. Common suite of the `sessions` + `sessions.accounts` port (contract §10). The same cases run against the
// memory adapter (identity-account-memory.test.cjs) and against PostgreSQL with the real modules
// (identity-account-contract-postgres.integration.cjs). Errors are the contract names of §10.
//
// A fixture from `await create()` gives: `port` ({ sessions, accounts }), `reopen()` (another port over the same stored
// data: restart or second writer), async `seed.{user,installation,vault,capability,provider,token}`, `capabilityStatus(id)`,
// `tokenExists(hash)`, `epoch` (the live OAuth guard epoch), `vaults` (identity-vaults) and `locks`. Each adapter declares what it leaves PENDING.
// The memory adapter has no locks (`locks: false`): this suite proves results, isolation, revocation, tombstones, secrets
// and no loss, NOT lock order, waits or races. Those stay with the PostgreSQL probes and P9-B.

const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { sha256String } = require('../auth-helpers');

const SESSION_PORT_METHODS = Object.freeze(['resolve', 'issue', 'revoke', 'revokeAll', 'list']);
const ACCOUNT_PORT_METHODS = Object.freeze([
  'loginCandidate', 'profile', 'providerCandidate', 'prepareProvider', 'permitProviderLink', 'completeProvider',
  'disconnectProvider', 'changePassword', 'requestReset', 'resetPassword', 'requestVerification', 'verifyEmail',
  'startEmailChange', 'resendEmailChange', 'confirmEmailChange', 'issueReauth', 'inspectMfa', 'enableMfa', 'disableMfa',
  'regenerateRecovery', 'notices', 'exportAccount', 'deleteAccount', 'register', 'signupGate', 'verifySignup',
  'resendSignup', 'signupStatus', 'claimSignup', 'finishSignup', 'failSignup', 'claimDelivery', 'completeDelivery',
  'cleanup', 'setupMfa', 'confirmProviderDelivery',
]);
// What each adapter leaves without port cases, and why. Every other method must run its cases.
// The memory adapter reimplements only P2-A/P2-B results; anything more would test a copy of itself.
const MEMORY_PENDING = Object.freeze(['providerCandidate', 'prepareProvider', 'completeProvider', 'confirmProviderDelivery',
  'disconnectProvider', 'register', 'signupGate', 'verifySignup', 'resendSignup', 'signupStatus', 'claimSignup',
  'finishSignup', 'failSignup', 'permitProviderLink', 'requestReset', 'resetPassword', 'requestVerification', 'verifyEmail',
  'startEmailChange', 'resendEmailChange', 'confirmEmailChange', 'setupMfa', 'inspectMfa', 'enableMfa', 'disableMfa',
  'regenerateRecovery', 'claimDelivery', 'completeDelivery', 'cleanup']);
// PostgreSQL: a provider login needs a P5 claim (H4 and the provider exchange of the route); P10 joins them.
const POSTGRES_PENDING = Object.freeze(['providerCandidate', 'prepareProvider', 'completeProvider',
  'confirmProviderDelivery']);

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
  const userId = await f.seed.user({ username: label, email, password: password(label), ...options });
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
  await f.seed.installation(userId, 'install-issuer');
  await f.seed.vault(userId, { chatId: -1001234, title: 'Vault issuer' });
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
  // §2.1/§2.5: the login links a free installation; another owner keeps its own (INSTALLATION_CONFLICT, nothing issued).
  const free = id('install-free');
  const linked = await f.port.sessions.issue({ userId, proof: actor.proof, installationId: free });
  assert.equal((await f.port.sessions.resolve(hashOf(linked))).installation_id, free);
  assert.ok((await f.port.sessions.resolve(hashOf(linked))).installation_linked_at);
  const stranger = await account(f, 'stranger');
  await f.seed.installation(stranger.userId, 'install-stranger');
  const before = (await f.port.sessions.list(userId)).length;
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof, installationId: 'install-stranger' }),
    code('INSTALLATION_CONFLICT'));
  assert.equal((await f.port.sessions.list(userId)).length, before);
});

covers(['revoke', 'resolve', 'issue'], 'an actor never ends or reads a session of another account', async f => {
  const a = await account(f, 'owner-a');
  const b = await account(f, 'owner-b');
  const actorA = await signIn(f.port, a.email);
  const actorB = await signIn(f.port, b.email);
  assert.equal(await f.port.sessions.revoke({ actor: actorB, target: actorA.sessionHash }), 0);
  assert.ok(await f.port.sessions.resolve(actorA.sessionHash));
  await assert.rejects(f.port.accounts.profile({ userId: b.userId, sessionHash: actorA.sessionHash }), code('SESSION_INVALID'));
  await assert.rejects(f.port.sessions.issue({ userId: b.userId, proof: actorA.proof }), code('ACCOUNT_PROOF_STALE'));
});

covers(['revoke'], 'revoking one session ends only it, its permits and its capabilities', async f => {
  const { userId, email } = await account(f, 'revoker');
  const actor = await signIn(f.port, email);
  const target = await signIn(f.port, email);
  const targetPermit = await permit(f.port, target);
  const mine = await f.seed.capability(userId, actor.sessionHash);
  const theirs = await f.seed.capability(userId, target.sessionHash);
  assert.equal(await f.port.sessions.revoke({ actor, target: target.sessionHash }), 1);
  assert.equal(await f.port.sessions.resolve(target.sessionHash), null);
  assert.ok(await f.port.sessions.resolve(actor.sessionHash));
  assert.equal(await f.capabilityStatus(theirs), 'REVOKED');
  assert.equal(await f.capabilityStatus(mine), 'ACTIVE');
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
  const cap = await f.seed.capability(userId, other.sessionHash);
  assert.equal(await f.port.sessions.revokeAll({ actor }), 3);
  for (const hash of [actor.sessionHash, other.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.equal(await f.capabilityStatus(cap), 'REVOKED');
  await assert.rejects(f.port.sessions.issue({ userId, proof: stale }), code('ACCOUNT_PROOF_STALE'));
  await assert.rejects(f.port.sessions.revokeAll({ actor }), code('SESSION_INVALID'));
});

covers(['changePassword', 'notices', 'loginCandidate'], 'a password change rotates only the actor session and keeps the others (D-F)', async f => {
  const { userId, email } = await account(f, 'changer');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const mine = await f.seed.capability(userId, actor.sessionHash);
  const theirs = await f.seed.capability(userId, other.sessionHash);
  const before = await f.port.sessions.resolve(actor.sessionHash);
  const replacementHash = freshHash();
  const result = await f.port.accounts.changePassword({ actor, proof: actor.proof, email, password: password('second'),
    replacementHash, noticeId: id('notice') });
  assert.equal(result.sessionHash, replacementHash);
  assert.equal(new Date(result.expiresAt).getTime(), new Date(before.expires_at).getTime());
  assert.equal(await f.port.sessions.resolve(actor.sessionHash), null);
  assert.ok(await f.port.sessions.resolve(replacementHash));
  assert.ok(await f.port.sessions.resolve(other.sessionHash));
  assert.equal(await f.capabilityStatus(mine), 'REVOKED');
  assert.equal(await f.capabilityStatus(theirs), 'ACTIVE');
  assert.equal((await f.port.accounts.loginCandidate(email)).hash, password('second').hash);
  await assert.rejects(f.port.sessions.issue({ userId, proof: other.proof }), code('ACCOUNT_PROOF_STALE'));
  const notices = await f.port.accounts.notices({ userId, sessionHash: replacementHash });
  assert.deepEqual(notices.map(item => item.type), ['password_changed']);
});

covers(['changePassword'], 'a rejected command changes nothing', async f => {
  const { email } = await account(f, 'rejected');
  const actor = await signIn(f.port, email);
  const stale = { ...actor.proof, generation: String(Number(actor.proof.generation) + 7) };
  await assert.rejects(f.port.accounts.changePassword({ actor, proof: stale, email, password: password('never'),
    replacementHash: freshHash(), noticeId: id('notice') }), code('ACCOUNT_PROOF_STALE'));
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
    password: password('never'), replacementHash: freshHash(), noticeId: id('notice') }), code('PASSWORD_VERIFIED_EMAIL_REQUIRED'));
});

covers(['issueReauth', 'exportAccount', 'notices'], 'export spends one permit of the same session and shows no secret', async f => {
  const { userId, email } = await account(f, 'exporter');
  await f.seed.installation(userId, 'install-exporter');
  await f.seed.vault(userId, { chatId: -100777, title: 'Vault exporter' });
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const granted = await permit(f.port, actor);
  await assert.rejects(f.port.accounts.exportAccount({ actor: { ...other, permitHash: granted.permitHash },
    receiptId: id('receipt') }), code('REAUTH_SCOPE_DENIED'));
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
  await f.seed.installation(userId, 'install-deleted');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const stale = (await signIn(f.port, email)).proof;
  const cap = await f.seed.capability(userId, other.sessionHash);
  const granted = await permit(f.port, actor);
  const receiptId = id('receipt');
  const deleted = await f.port.accounts.deleteAccount({ actor: granted, receiptId, retentionDays: 30 });
  assert.equal(deleted.receipt.id, receiptId);
  assert.equal(deleted.receipt.retention_days, 30);
  for (const hash of [actor.sessionHash, other.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.deepEqual(await f.port.sessions.list(userId), []);
  assert.equal(await f.port.accounts.loginCandidate(email), null);
  assert.equal(await f.capabilityStatus(cap), 'REVOKED');
  await assert.rejects(f.port.sessions.issue({ userId, proof: stale }), code('ACCOUNT_PROOF_STALE'));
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
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof }), code('ACCOUNT_PROOF_STALE'));
  const restarted = f.reopen();
  assert.equal((await restarted.accounts.loginCandidate(email)).hash, password('durable-2').hash);
  assert.deepEqual((await restarted.accounts.notices({ userId, sessionHash: replacementHash })).map(n => n.type),
    ['password_changed']);
});

// ---- P9-B: these run the real P2-A/P2-B/P2-C/P3/P4 modules on the PostgreSQL adapter (PENDING in memory). ----

// RFC 6238 code for a base32 secret, as an authenticator app computes it.
function totp(secret, at = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret.replace(/=+$/, '').toUpperCase()].map(char => alphabet.indexOf(char).toString(2).padStart(5, '0'))
    .join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  return String((digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// Claims the next mail through the port, checks its kind, and marks it sent once.
async function mail(port, kind) {
  const claimed = await port.accounts.claimDelivery();
  assert.ok(claimed, `a ${kind} mail is waiting`);
  assert.equal(claimed.kind, kind);
  assert.equal(typeof claimed.secret.email, 'string', 'the worker reads `email`');
  assert.equal(await port.accounts.completeDelivery(claimed, { ok: true }), true);
  assert.equal(await port.accounts.completeDelivery(claimed, { ok: true }), false, 'one completion per claim');
  return claimed.secret;
}

covers(['requestReset', 'resetPassword', 'claimDelivery', 'completeDelivery'], 'a reset mail resets the password once and closes every session', async f => {
  const { userId, email } = await account(f, 'resetter');
  const a = await signIn(f.port, email);
  const b = await signIn(f.port, email);
  assert.deepEqual(await f.port.accounts.requestReset({ email: 'nobody@example.test' }), { queued: false });
  assert.deepEqual(await f.port.accounts.requestReset({ email: email.toUpperCase() }), { queued: true });
  const secret = await mail(f.port, 'password_reset');
  assert.equal(secret.email, email);
  assert.equal(await f.port.accounts.claimDelivery(), null, 'nothing else queued');
  await f.port.accounts.resetPassword({ token: secret.token, password: password('reset-2') });
  for (const hash of [a.sessionHash, b.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.equal((await f.port.accounts.loginCandidate(email)).hash, password('reset-2').hash);
  await assert.rejects(f.port.accounts.resetPassword({ token: secret.token, password: password('reset-3') }),
    code('ACCOUNT_TOKEN_INVALID'));
  await assert.rejects(f.port.sessions.issue({ userId, proof: a.proof }), code('ACCOUNT_PROOF_STALE'));
});

covers(['requestVerification', 'verifyEmail'], 'a verification mail verifies the current email of its own account', async f => {
  const { email } = await account(f, 'verifier', { verified: false });
  const actor = await signIn(f.port, email);
  assert.equal((await f.port.accounts.profile(actor)).status.email_verified, false);
  assert.deepEqual(await f.port.accounts.requestVerification({ actor, email }), { queued: true });
  const secret = await mail(f.port, 'email_verification');
  assert.deepEqual(await f.port.accounts.verifyEmail({ token: secret.token }), { ok: true });
  assert.equal((await f.port.accounts.profile(actor)).status.email_verified, true);
  await assert.rejects(f.port.accounts.verifyEmail({ token: secret.token }), code('ACCOUNT_TOKEN_INVALID'));
});

covers(['startEmailChange', 'resendEmailChange', 'confirmEmailChange'], 'an email change needs a permit, keeps its cooldown and confirms with its own token', async f => {
  const { email } = await account(f, 'mover');
  const actor = await signIn(f.port, email);
  const other = await signIn(f.port, email);
  const newEmail = `moved-${randomBytes(4).toString('hex')}@example.test`;
  await assert.rejects(f.port.accounts.startEmailChange({ actor, newEmail }), code('REAUTH_REQUIRED'));
  const granted = await permit(f.port, actor);
  const started = await f.port.accounts.startEmailChange({ actor: granted, newEmail });
  assert.equal(started.pending, true);
  await assert.rejects(f.port.accounts.resendEmailChange({ actor }),
    error => error?.code === 'EMAIL_CHANGE_RESEND_COOLDOWN' && error.retryAfterMs > 0);
  const secret = await mail(f.port, 'email_change_confirmation');
  assert.equal(secret.email, newEmail);
  const confirmed = await f.port.accounts.confirmEmailChange({ actor, token: secret.token });
  assert.equal(confirmed.email, newEmail);
  for (const hash of [actor.sessionHash, other.sessionHash]) assert.equal(await f.port.sessions.resolve(hash), null);
  assert.equal(await f.port.accounts.loginCandidate(email), null);
  assert.ok(await f.port.accounts.loginCandidate(newEmail));
  const notice = await mail(f.port, 'email_changed_notice');
  assert.equal(notice.email, email, 'the old address is told');
});

covers(['setupMfa', 'enableMfa', 'inspectMfa', 'regenerateRecovery', 'disableMfa'], 'MFA: setup in RAM, enable with a code, regenerate with a permit, disable with a bound proof', async f => {
  const { userId, email } = await account(f, 'factor');
  const actor = await signIn(f.port, email);
  const setup = await f.port.accounts.setupMfa(actor);
  const wrong = totp(setup.secret) === '000000' ? '111111' : '000000';
  await assert.rejects(f.port.accounts.enableMfa({ actor, code: wrong }), code('MFA_INVALID'));
  const enabled = await f.port.accounts.enableMfa({ actor, code: totp(setup.secret) });
  assert.ok(enabled.recovery_codes.length > 0);
  await assert.rejects(f.port.accounts.setupMfa(actor), code('MFA_ALREADY_ENABLED'));
  // Enabling bumps G: the actor session survives, the old password proof does not.
  await assert.rejects(f.port.sessions.issue({ userId, proof: actor.proof }), code('ACCOUNT_PROOF_STALE'));
  const factor = await f.port.accounts.inspectMfa(actor);
  assert.ok(factor.factor_id);
  assert.equal(JSON.stringify(factor).includes(setup.secret), false, 'the TOTP secret stays encrypted');
  await assert.rejects(f.port.accounts.regenerateRecovery({ actor }), code('REAUTH_REQUIRED'));
  const regenerated = await f.port.accounts.regenerateRecovery({ actor: await permit(f.port, actor) });
  assert.notDeepEqual(regenerated.recovery_codes, enabled.recovery_codes);
  assert.equal((await f.port.accounts.profile(actor)).user.mfaEnabled, true);
  const current = await f.port.accounts.inspectMfa(actor);
  const proof = { kind: 'password', userId, sessionHash: actor.sessionHash, generation: current.generation,
    factorId: current.factor_id, recoveryHash: null };
  assert.deepEqual(await f.port.accounts.disableMfa({ actor, proof }), { ok: true });
  assert.equal((await f.port.accounts.profile(actor)).user.mfaEnabled, false);
});

covers(['permitProviderLink', 'disconnectProvider'], 'linking spends a permit under the live epoch; disconnecting removes only that provider', async f => {
  const { userId, email } = await account(f, 'linker');
  const actor = await signIn(f.port, email);
  const granted = await permit(f.port, actor);
  await assert.rejects(f.port.accounts.permitProviderLink({ actor: granted, epoch: '0'.repeat(32) }),
    code('OAUTH_EPOCH_INVALID'));
  const link = await f.port.accounts.permitProviderLink({ actor: granted, epoch: f.epoch });
  assert.deepEqual({ userId: link.userId, sessionHash: link.sessionHash }, { userId, sessionHash: actor.sessionHash });
  await assert.rejects(f.port.accounts.permitProviderLink({ actor: granted, epoch: f.epoch }), code('REAUTH_REQUIRED'));
  await f.seed.provider(userId, 'google', `sub-${randomBytes(4).toString('hex')}`);
  assert.ok((await f.port.accounts.profile(actor)).user.providers.google);
  // Disconnecting is sensitive (§10): without a permit it is refused, with one it removes only that provider.
  await assert.rejects(f.port.accounts.disconnectProvider({ provider: 'google', actor }), code('REAUTH_REQUIRED'));
  await f.port.accounts.disconnectProvider({ provider: 'google', actor: await permit(f.port, actor) });
  assert.equal((await f.port.accounts.profile(actor)).user.providers.google, undefined);
  assert.ok(await f.port.sessions.resolve(actor.sessionHash), 'the password keeps the account reachable');
});

covers(['cleanup'], 'cleanup removes expired tokens and keeps live ones', async f => {
  const { userId } = await account(f, 'cleaner');
  const expired = await f.seed.token(userId, { expired: true });
  const live = await f.seed.token(userId, { expired: false });
  assert.ok(await f.port.accounts.cleanup() >= 1);
  assert.equal(await f.tokenExists(expired), false);
  assert.equal(await f.tokenExists(live), true);
});

covers(['register', 'signupGate', 'verifySignup', 'resendSignup', 'signupStatus', 'claimSignup', 'finishSignup', 'failSignup'], 'a signup verifies by code, activates once and a late failure changes nothing', async f => {
  const email = `signup-${randomBytes(4).toString('hex')}@example.test`;
  const registered = await f.port.accounts.register({ email, usernameBase: 'newcomer', password: 'long-enough-1',
    mailAllowed: true });
  assert.equal(registered.created, true);
  const input = { signupId: registered.signup_id, continuation: registered.continuation };
  assert.equal((await f.port.accounts.signupGate(email)).blocked, true);
  const secret = await mail(f.port, 'signup_verification');
  assert.equal(secret.email, email);
  await assert.rejects(f.port.accounts.resendSignup(input), error => typeof error?.code === 'string', 'cooldown');
  await f.port.accounts.verifySignup({ ...input, challenge: secret.manual_code });
  const activationId = randomUUID();
  const claimed = await f.port.accounts.claimSignup({ ...input, activationId });
  assert.equal(claimed.status, 'PROVISIONING');
  // §4.3: the vault is created under the signup admission (begin + assign) before the signup may finish.
  const attemptId = randomUUID();
  const vaultAdmission = { kind: 'signup', signupId: input.signupId, activationId };
  assert.equal((await f.vaults.begin({ userId: claimed.userId, attemptId, limit: 1_000,
    admission: { ...vaultAdmission, activationId: randomUUID() } }).catch(error => error)).code, 'SIGNUP_CONCESSION_LOST');
  assert.equal((await f.vaults.begin({ userId: claimed.userId, attemptId, limit: 1_000, admission: vaultAdmission })).status,
    'create');
  assert.equal((await f.vaults.assign({ userId: claimed.userId, chatId: `-100${Date.now()}`, title: 'Vault signup',
    attemptId })).status, 'assigned');
  const sessionHash = freshHash();
  await f.port.accounts.finishSignup({ signupId: input.signupId, activationId, sessionHash,
    sessionExpiresAt: Date.now() + 3_600_000 });
  assert.equal((await f.port.accounts.signupStatus(input)).status, 'ACTIVE');
  assert.ok(await f.port.sessions.resolve(sessionHash));
  assert.equal((await f.port.accounts.signupGate(email)).blocked, false);
  await assert.rejects(f.port.accounts.failSignup({ signupId: input.signupId, activationId, kind: 'retry' }));
  assert.equal((await f.port.accounts.signupStatus(input)).status, 'ACTIVE');
});

// `pending`: the methods this adapter leaves without cases; their cases are skipped and named. `setup`/`teardown` wrap
// the file (PostgreSQL creates and drops its own database); `create` gives one fixture per case.
function defineAccountContract({ name, create, pending = [], setup = null, teardown = null }) {
  describe(`sessions.accounts contract · ${name}`, () => {
    if (setup) before(setup);
    if (teardown) after(teardown);
    test('the port is complete and every method has a case or is declared PENDING', async () => {
      const f = await create();
      try {
        assert.deepEqual(Object.keys(f.port.sessions).sort(), [...SESSION_PORT_METHODS].sort());
        assert.deepEqual(Object.keys(f.port.accounts).sort(), [...ACCOUNT_PORT_METHODS].sort());
        for (const group of [f.port.sessions, f.port.accounts]) {
          for (const method of Object.values(group)) assert.equal(typeof method, 'function');
        }
        const covered = new Set(CASES.flatMap(item => item.methods));
        for (const method of [...SESSION_PORT_METHODS, ...ACCOUNT_PORT_METHODS]) {
          assert.ok(covered.has(method) || pending.includes(method), `${method}: no case and not PENDING`);
        }
        for (const method of pending) assert.ok(ACCOUNT_PORT_METHODS.includes(method), `pending ${method}`);
        assert.equal(typeof f.locks, 'boolean');
      } finally {
        await f.close?.();
      }
    });
    for (const { name: caseName, methods, body } of CASES) {
      const skipped = methods.filter(method => pending.includes(method));
      test(caseName, { skip: skipped.length ? `PENDING in ${name}: ${skipped.join(', ')}` : false }, async () => {
        const f = await create();
        try {
          await body(f);
        } finally {
          await f.close?.();
        }
      });
    }
  });
}

module.exports = { ACCOUNT_PORT_METHODS, MEMORY_PENDING, POSTGRES_PENDING, SESSION_PORT_METHODS, defineAccountContract };
