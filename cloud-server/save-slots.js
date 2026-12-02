'use strict';

// S2: every save keeps full copies in the control-plane queue until PostgreSQL confirms it. This limits how many requests
// of one account that can save are in progress at the same time. It is not a rate limit: a slot is free again once the
// work and the saves of its request have ended, whatever happened to the client.

const BUSY = Object.freeze({ error: 'Too many requests are still in progress. Please retry shortly.', code: 'AUTH_SAVES_BUSY' });

// Signing out and changing the password have their own slots, so other requests of the account cannot block them.
const LIMITS = Object.freeze({ account: 16, logout: 4, password: 4, signIn: 4 });

// Routes that can save for the account of their session. Closing other sessions does not use this queue.
const ACCOUNT_ROUTES = new Map([
  ...['/auth/session', '/auth/account', '/auth/email/change', '/auth/mfa/setup', '/auth/mfa/enable', '/auth/mfa/disable',
    '/auth/oauth/disconnect', '/telegram/disconnect'].map(route => [route, 'account']),
  ['/auth/logout', 'logout'],
  ['/auth/password/change', 'password'],
]);

// The account is known only inside these handlers, which call enterSignIn() before their first save. The signup needs no
// slot: PostgreSQL already allows only one activation at a time per signup, and it waits for its own saves.
const SIGN_IN_ROUTES = new Set(['/auth/login', '/auth/oauth/:provider/callback', '/auth/oauth/poll']);

// This answer confirms nothing, so it does not wait for the queue. Waiting would keep the rejected requests open.
function markBusy(res) {
  res.locals.beatGalerDurabilityBypass = true;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Retry-After', '1');
  return res.status(429);
}

function rejectBusy(res) {
  return markBusy(res).json(BUSY);
}

// False if this account has no free slot to sign in. Without the PostgreSQL queue there is no limit.
function enterSignIn(req, accountId) {
  return req.beatgalerEnterSignIn ? req.beatgalerEnterSignIn(accountId) : true;
}

function createSaveSlots({ flush }) {
  const used = new Map(); // `group:account` -> slots in use. An account with none has no entry.
  const requests = new WeakMap();

  // Returns how to end the work of the request, or null if there is no free slot.
  function acquire(group, accountId) {
    const key = `${group}:${accountId}`;
    const count = used.get(key) || 0;
    if (count >= LIMITS[group]) return null;
    used.set(key, count + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      // Includes every save queued until now. A failed one also ends here: the queue keeps its own error.
      const release = () => {
        const left = used.get(key) - 1;
        if (left) used.set(key, left);
        else used.delete(key);
      };
      flush().then(release, release);
    };
  }

  function enter(group, req, res, next) {
    // Only the session that session-security has validated. Without one, these routes answer 401 and save nothing.
    const accountId = req.beatgalerSessionSecurity?.ok ? req.beatgalerSessionSecurity.userId : null;
    if (!accountId) return next();
    const end = acquire(group, accountId);
    if (!end) return rejectBusy(res);
    // A disconnected client does not answer the request: only the server calls these two.
    const request = { end, running: 0, answered: false, checks: new Set() };
    for (const method of ['end', 'destroy']) {
      const original = res[method];
      res[method] = function answer(...args) {
        request.answered = true;
        for (const check of request.checks) check();
        return original.apply(this, args);
      };
    }
    requests.set(req, request);
    return track((_req, _res, go) => go())(req, res, next);
  }

  // Counts a handler as running until it settles. A middleware must also have passed the request on or answered it: it
  // may do so later, from a callback. The next handler starts inside next(), so there is no gap between them.
  function track(handler, { last = false } = {}) {
    return function trackedHandler(req, res, next) {
      const request = requests.get(req);
      if (!request) return handler(req, res, next);
      let settled = false;
      let passed = last;
      const check = () => {
        if (!settled || !(passed || request.answered) || !request.checks.delete(check)) return;
        request.running -= 1;
        if (!request.running) request.end();
      };
      const settle = () => { settled = true; check(); };
      const fail = error => { passed = true; settle(); throw error; };
      const pass = (...args) => {
        try { return next(...args); } finally { passed = true; check(); }
      };
      request.running += 1;
      request.checks.add(check);
      let result;
      try { result = handler(req, res, pass); } catch (error) { return fail(error); }
      if (typeof result?.then !== 'function') {
        settle();
        return result;
      }
      return result.then(value => { settle(); return value; }, fail);
    };
  }

  function trackSignIn(handler) {
    return async function signInHandler(req, res, next) {
      const ends = [];
      req.beatgalerEnterSignIn = accountId => {
        const end = acquire('signIn', accountId);
        if (end) ends.push(end);
        return Boolean(end);
      };
      try { return await handler(req, res, next); } finally { for (const end of ends) end(); }
    };
  }

  function handlersFor(routePath, handlers) {
    const group = ACCOUNT_ROUTES.get(routePath);
    if (group) {
      const tracked = handlers.map((handler, index) => track(handler, { last: index === handlers.length - 1 }));
      return [(req, res, next) => enter(group, req, res, next), ...tracked];
    }
    if (SIGN_IN_ROUTES.has(routePath)) return [...handlers.slice(0, -1), trackSignIn(handlers.at(-1))];
    return handlers;
  }

  return { handlersFor, used };
}

module.exports = { BUSY, LIMITS, ACCOUNT_ROUTES, SIGN_IN_ROUTES, createSaveSlots, enterSignIn, markBusy, rejectBusy };
