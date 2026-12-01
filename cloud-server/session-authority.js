'use strict';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INVALID = 'SESSION_INVALID';
const UNAVAILABLE = 'SESSION_AUTHORITY_UNAVAILABLE';
const OPERATIONS = ['resolve', 'issue', 'revoke', 'revokeAll', 'list'];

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

// The only session interface for HTTP consumers. The port (PostgreSQL, or JSON until E6) is the authority.
// The local E5 lists can only reject what the port accepts. Nothing is kept between calls.
function createSessionAuthority(port) {
  const rejections = new Set();
  const watchers = new Set();

  async function call(operation, input) {
    try {
      return await port[operation](input);
    } catch (error) {
      // Any other failure, including an indeterminate COMMIT, is neither "no session" nor an authorization.
      throw failure(error?.code === INVALID ? INVALID : UNAVAILABLE);
    }
  }

  function notifyRevoked(userId) {
    for (const watcher of [...watchers]) watcher(String(userId));
  }

  async function revoke(operation, input) {
    try {
      return await call(operation, input);
    } finally {
      // An indeterminate COMMIT may have removed the session, so watchers must ask again.
      notifyRevoked(input.userId);
    }
  }

  return Object.freeze({
    json: port.json,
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
  SESSION_TTL_MS, SESSION_OPERATIONS: OPERATIONS, createSessionAuthority, requestSession, sendSessionInvalid, sendSessionUnavailable,
};
