'use strict';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INVALID = 'SESSION_INVALID';
const UNAVAILABLE = 'SESSION_AUTHORITY_UNAVAILABLE';
const OPERATIONS = ['resolve', 'issue', 'revoke', 'revokeAll', 'list'];
const INSTALLATION_OPERATIONS = ['owner', 'check', 'list', 'reserve', 'renew', 'release', 'link', 'linkNewAccount', 'unlink'];
const VAULT_OPERATIONS = ['read', 'flush', 'begin', 'assign', 'cancel'];
const INSTALLATION_REFUSALS = new Map([
  ['INSTALLATION_CONFLICT', { status: 403, message: 'This installation belongs to another BeatGaler account.' }],
  ['INSTALLATION_CLAIM_BUSY', {
    status: 403, message: 'This installation is already being claimed by another authenticated flow. Try again.',
  }],
  ['INSTALLATION_NOT_AUTHORIZED', {
    status: 403, message: 'This installation is not authorized for the signed-in account.',
  }],
  ['INSTALLATION_LIMIT', { status: 403, message: 'This account has reached its installation limit.' }],
  ['INSTALLATION_ID_INVALID', { status: 400, message: 'installationId is invalid.' }],
]);

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// The session that the single request resolver (session-security) accepted.
function requestSession(req) {
  const session = req?.beatgalerSessionSecurity;
  return session?.ok ? session : null;
}

// The vault in the same row as the session, as `vaults.read` returns it, or null if its user has none.
function sessionVault(record) {
  if (!record?.vault_chat_id) return null;
  return { telegram_chat_id: record.vault_chat_id, title: record.vault_title ?? null, created_at: record.vault_created_at ?? null };
}

function sendSessionInvalid(res) {
  return res.status(401).json({ error: 'Session invalid. Sign in again.', code: INVALID });
}

function sendSessionUnavailable(res) {
  return res.status(503).json({ error: 'Session validation is temporarily unavailable.', code: UNAVAILABLE });
}

// To a consumer, a lost reservation is an installation that another flow is claiming.
// Any other failure, including an indeterminate COMMIT, is not "no session", "no owner" or an authorization.
function authorityFailure(error) {
  const code = error?.code === 'INSTALLATION_RESERVATION_LOST' ? 'INSTALLATION_CLAIM_BUSY' : error?.code;
  return failure(code === INVALID || INSTALLATION_REFUSALS.has(code) ? code : UNAVAILABLE);
}

// { status, message } if the authority refused the installation, or null for any other error.
function installationRefusal(error) {
  return INSTALLATION_REFUSALS.get(error?.code) ?? null;
}

// Answers a failed installation or session command. Returns false, without answering, for any other error.
function sendAuthorityFailure(res, error) {
  const refusal = installationRefusal(error);
  if (refusal) res.status(refusal.status).json({ error: refusal.message });
  else if (error?.code === INVALID) sendSessionInvalid(res);
  else if (error?.code === UNAVAILABLE) sendSessionUnavailable(res);
  else return false;
  return true;
}

// Renews the installation that the containment guard reserved for this OAuth callback. Required after the provider
// answers and before any change to an account: without a reservation, the flow ends here.
async function renewRequestInstallation(req) {
  if (typeof req?.beatgalerRenewInstallation !== 'function') throw failure(UNAVAILABLE);
  await req.beatgalerRenewInstallation();
}

// The only session, installation and vault interface for HTTP consumers. The port (PostgreSQL, or JSON until E6) is the
// authority. The local E5 lists can only reject what the port accepts. Nothing is kept between calls.
function createSessionAuthority(port) {
  const rejections = new Set();
  const watchers = new Set();

  async function call(operation, input, target = port) {
    try {
      return await target[operation](input);
    } catch (error) {
      throw authorityFailure(error);
    }
  }

  function forward(names, target) {
    return Object.fromEntries(names.map(name => [name, input => call(name, input, target)]));
  }

  // Without `link`, something was withdrawn and any session of this user may be affected. With `link`, only that session
  // can lose an installation, and others may recover theirs.
  function notifyRevoked(userId, link = null) {
    for (const watcher of [...watchers]) watcher(String(userId), link);
  }

  async function notifying(operation, input, { target, link } = {}) {
    try {
      return await call(operation, input, target);
    } finally {
      // An indeterminate COMMIT may have made the change, so watchers must ask again.
      notifyRevoked(input.userId, link);
    }
  }

  return Object.freeze({
    json: port.json,
    installations: Object.freeze({
      ...forward(INSTALLATION_OPERATIONS, port.installations),
      unlink: input => notifying('unlink', input, { target: port.installations }),
      link: input => notifying('link', input, {
        target: port.installations, link: { sessionHash: input.sessionHash, installationId: input.installation?.installationId },
      }),
    }),
    // Every failure except SESSION_INVALID leaves the result unknown: `user-storage-lifecycle` depends on that. An
    // operation that the port lacks stays missing, so identity-reader-guard refuses to start.
    vaults: Object.freeze(forward(VAULT_OPERATIONS.filter(name => typeof port.vaults?.[name] === 'function'), port.vaults)),
    async resolve(sessionHash) {
      const record = await call('resolve', sessionHash);
      // Read the lists after the authority answers: a local revocation may finish meanwhile.
      const rejected = record && [...rejections].some(rejects => rejects(sessionHash, String(record.user_id)));
      return record && !rejected ? record : null;
    },
    // Signing in can return an installation to another session of the same user. A signup has no earlier session.
    issue: input => (input.installation ? notifying('issue', input, { link: {} }) : call('issue', input)),
    revoke: input => notifying('revoke', input),
    revokeAll: input => notifying('revokeAll', input),
    list: userId => call('list', userId),
    rejectWhen(rejects) { rejections.add(rejects); },
    // Synchronous: whether a local list (sign-out, reset, deletion) already closed this session (X135).
    rejects: (sessionHash, userId) => [...rejections].some(rejects => rejects(sessionHash, String(userId))),
    notifyRevoked,
    watchRevocations(watcher) {
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    },
  });
}

module.exports = {
  SESSION_TTL_MS, SESSION_OPERATIONS: OPERATIONS, INSTALLATION_OPERATIONS, VAULT_OPERATIONS, createSessionAuthority,
  installationRefusal, renewRequestInstallation, requestSession, sendAuthorityFailure, sendSessionInvalid,
  sendSessionUnavailable, sessionVault,
};
