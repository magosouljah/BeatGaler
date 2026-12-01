'use strict';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INVALID = 'SESSION_INVALID';
const UNAVAILABLE = 'SESSION_AUTHORITY_UNAVAILABLE';
const OPERATIONS = ['resolve', 'issue', 'revoke', 'revokeAll', 'list'];
const INSTALLATION_OPERATIONS = ['owner', 'list', 'reserve', 'renew', 'release', 'link', 'linkNewAccount', 'unlink'];
const INSTALLATION_REFUSALS = new Map([
  ['INSTALLATION_CONFLICT', { status: 403, message: 'This installation belongs to another BeatGaler account.' }],
  ['INSTALLATION_CLAIM_BUSY', {
    status: 403, message: 'This installation is already being claimed by another authenticated flow. Try again.',
  }],
  ['INSTALLATION_NOT_AUTHORIZED', {
    status: 403, message: 'This installation is not authorized for the signed-in account.',
  }],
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

// The only session and installation interface for HTTP consumers. The port (PostgreSQL, or JSON until E6) is the authority.
// The local E5 lists can only reject what the port accepts. Nothing is kept between calls.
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

  function notifyRevoked(userId) {
    for (const watcher of [...watchers]) watcher(String(userId));
  }

  async function revoke(operation, input, target) {
    try {
      return await call(operation, input, target);
    } finally {
      // An indeterminate COMMIT may have removed the session or the link, so watchers must ask again.
      notifyRevoked(input.userId);
    }
  }

  return Object.freeze({
    json: port.json,
    installations: Object.freeze({
      ...Object.fromEntries(
        INSTALLATION_OPERATIONS.map(operation => [operation, input => call(operation, input, port.installations)]),
      ),
      unlink: input => revoke('unlink', input, port.installations),
    }),
    async resolve(sessionHash) {
      const record = await call('resolve', sessionHash);
      // Read the lists after the authority answers: a local revocation may finish meanwhile.
      const rejected = record && [...rejections].some(rejects => rejects(sessionHash, String(record.user_id)));
      return record && !rejected ? record : null;
    },
    issue: input => call('issue', input),
    revoke: input => revoke('revoke', input),
    revokeAll: input => revoke('revokeAll', input),
    list: userId => call('list', userId),
    rejectWhen(rejects) { rejections.add(rejects); },
    notifyRevoked,
    watchRevocations(watcher) {
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    },
  });
}

module.exports = {
  SESSION_TTL_MS, SESSION_OPERATIONS: OPERATIONS, INSTALLATION_OPERATIONS, createSessionAuthority, installationRefusal,
  requestSession, sendAuthorityFailure, sendSessionInvalid, sendSessionUnavailable,
};
