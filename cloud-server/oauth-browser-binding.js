'use strict';

// X133: a Google or X flow started on the Web can only be finished and collected by the browser that started it. Each
// flow gets its own cookie; only the hash of its secret is kept, in memory like the flow itself, so a stolen link or flow
// ID is useless, and a victim cannot finish a flow started by someone else.
//
// The Web starts and collects through its own host (https://beatgaler.com/beatgaler-api), but the provider returns to
// BEATGALER_OAUTH_PUBLIC_BASE (https://api.beatgaler.com), which never receives a `__Host-` cookie of the Web host. A
// callback without the cookie is therefore sent once to the Web host, before any other guard sees it and before the code
// is exchanged. SameSite is Lax because that navigation starts at the provider, where a Strict cookie is not sent.
//
// Owner's decision (2026-12-01): there is no Desktop app. Its flows could not be bound (the system browser shares no
// cookies with it), and anyone could have started one to take another person's session, so a client that is not the Web
// cannot start Google or X at all: sign-in, linking or reauthentication. Every flow is bound to its browser.
//
// Owner's decision (2026-12-02): neither can it sign in, restore its session or renew it (the password change issues a
// new token). The Web always sends its header on these requests (AccountGate.tsx, authRequest), also when it restores
// with an old bearer token. The existing sessions are closed by the operator command scripts/close-all-sessions.cjs.

const crypto = require('node:crypto');
const { requiredEnv } = require('./runtime-env');
const { appendSetCookie, bearerToken, parseCookies, requestHost } = require('./session-security');

const COOKIE_PREFIX = '__Host-beatgaler_oauth_';
// The path under which the Web host serves this Cloud (deploy/web/beatgaler.com.conf).
const WEB_API_PATH = '/beatgaler-api';
const RETURN_MARK = 'beatgaler_return';
// Longer than the flow and its result, which last ten minutes each: a flow that is not here is rejected, never unbound.
const FLOW_TTL_MS = 25 * 60 * 1000;
// N1: the client collects every 0.9 s for up to ten minutes (667 times). A collection that owns its flow counts here
// instead of in the durable limits, which would stop it after about 18 s; this one takes no database work. Each flow may
// collect this many times plus once per second, so 800 in ten minutes, and after a burst it can soon collect again.
// Starting flows still has its own limits.
const POLL_BURST = 200;
// Collections without a valid flow: what the durable limit allows per address, but in memory.
const UNKNOWN_POLL_WINDOW_MS = 10 * 60 * 1000;
const UNKNOWN_POLLS_PER_IP = 40;
const MAX_TRACKED_IPS = 10_000;

const sha256 = value => crypto.createHash('sha256').update(String(value || '')).digest('hex');

// Routes that create or renew a session, or start or finish a signup that ends in one. Only the Web, by its header: a
// cookie alone is not enough here. This retires Desktop; it is not access control (any client can send the header).
const WEB_SESSION_ROUTES = new Set([
  '/auth/login', '/auth/session', '/auth/password/change',
  '/auth/register', '/auth/signup/verify', '/auth/signup/status', '/auth/signup/resend',
]);
const WEB_CLIENT_REQUIRED = Object.freeze({
  error: 'Use BeatGaler on the web.', code: 'WEB_CLIENT_REQUIRED',
});

function requireWebHeader(req, res, next) {
  if (String(req?.headers?.['x-beatgaler-client'] || '').trim().toLowerCase() === 'web') return next();
  return res.status(403).json(WEB_CLIENT_REQUIRED);
}

// The same rule for the whole app, ahead of any parser: the core's app-wide JSON parser runs before the route guards.
function webSessionGate(req, res, next) {
  const route = String(req.path || '').toLowerCase().replace(/\/$/, '');
  return req.method === 'POST' && WEB_SESSION_ROUTES.has(route) ? requireWebHeader(req, res, next) : next();
}

function originOf(value) {
  try { return new URL(String(value || '')).origin; } catch { return ''; }
}

function createOAuthBrowserBinding({ env = requiredEnv(), now = () => Date.now() } = {}) {
  const callbackOrigin = originOf(env.BEATGALER_OAUTH_PUBLIC_BASE || env.BEATGALER_PUBLIC_BASE);
  const webOrigins = new Set(String(env.BEATGALER_ALLOWED_ORIGINS || '').split(',').map(originOf).filter(Boolean));
  const flows = new Map(); // By the hash of the flow ID, oldest first.
  const states = new Map(); // The same flows, by the hash of their state.
  const unknownPolls = new Map(); // By address, oldest window first.

  function forget(flow) {
    flows.delete(flow.flow);
    states.delete(flow.state);
  }

  function find(index, value) {
    for (const flow of flows.values()) {
      if (flow.expiresAt > now()) break;
      forget(flow);
    }
    return index.get(sha256(value)) || null;
  }

  // Counts one collection, unless there are too many: then it returns how long to wait.
  function waitToPoll(flow) {
    const wait = flow.startedAt + (flow.polls - POLL_BURST + 1) * 1000 - now();
    if (wait > 0) return wait;
    flow.polls += 1;
    return 0;
  }

  function waitForUnknownFlow(req) {
    for (const [ip, counter] of unknownPolls) {
      if (counter.windowEndsAt > now() && unknownPolls.size < MAX_TRACKED_IPS) break;
      unknownPolls.delete(ip);
    }
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    let counter = unknownPolls.get(ip);
    if (!counter || counter.windowEndsAt <= now()) {
      unknownPolls.delete(ip);
      unknownPolls.set(ip, counter = { windowEndsAt: now() + UNKNOWN_POLL_WINDOW_MS, polls: 0 });
    }
    counter.polls += 1;
    return counter.polls > UNKNOWN_POLLS_PER_IP ? counter.windowEndsAt - now() : 0;
  }

  function tooManyPolls(res, waitMs) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(waitMs / 1000))));
    return res.status(429).json({ error: 'Too many authentication attempts. Please retry later.', code: 'AUTH_RATE_LIMITED' });
  }

  function ownsFlow(req, flow) {
    const presented = Buffer.from(sha256(parseCookies(req)[flow.cookie]), 'hex');
    return crypto.timingSafeEqual(presented, Buffer.from(flow.browserHash, 'hex'));
  }

  const cookie = (flow, value, maxAge) => `${flow.cookie}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

  function start(req, res, next) {
    if (String(req?.headers?.['x-beatgaler-client'] || '').trim().toLowerCase() !== 'web') {
      return res.status(403).json({ error: 'Authentication service is temporarily unavailable. Please try again.', code: 'OAUTH_BROWSER_REQUIRED' });
    }
    // The host where this browser keeps the cookie. Never send the callback to one that is not allowed.
    const webOrigin = originOf(`https://${requestHost(req)}`);
    // The handler that starts the flow (server-core or the reauthentication) calls this right before answering with
    // `payload`. `main` wraps res.json instead; this branch does not reassign response methods (ratchet P2).
    req.beatgalerOAuthStarted = payload => {
      if (Number(res.statusCode || 200) < 300 && payload?.flow_id && payload?.authorization_url) {
        const flow = {
          flow: sha256(payload.flow_id),
          state: sha256(new URL(payload.authorization_url).searchParams.get('state')),
          startedAt: now(),
          polls: 0,
          expiresAt: now() + FLOW_TTL_MS,
          // Only its session can collect a reauthentication.
          session: payload.purpose === 'reauth' ? sha256(bearerToken(req)) : '',
        };
        find(flows, ''); // Forget the expired ones.
        const secret = crypto.randomBytes(32).toString('base64url');
        flow.cookie = `${COOKIE_PREFIX}${flow.flow.slice(0, 16)}`;
        flow.browserHash = sha256(secret);
        flow.returnOrigin = webOrigins.has(webOrigin) && webOrigin !== callbackOrigin ? webOrigin : '';
        appendSetCookie(res, cookie(flow, secret, FLOW_TTL_MS / 1000));
        flows.set(flow.flow, flow);
        states.set(flow.state, flow);
      }
    };
    next();
  }

  function callback(req, res, next) {
    const flow = find(states, req.query?.state);
    if (flow && !flow.returned && ownsFlow(req, flow)) {
      flow.returned = true;
      return next();
    }
    if (flow?.returnOrigin && !flow.returned && !req.query[RETURN_MARK] && ['google', 'x'].includes(req.params.provider)) {
      const query = new URLSearchParams(String(req.url).split('?')[1]);
      query.set(RETURN_MARK, '1');
      return res.redirect(303, `${flow.returnOrigin}${WEB_API_PATH}/auth/oauth/${req.params.provider}/callback?${query}`);
    }
    return res.status(400).send('BeatGaler sign-in request expired. Return to BeatGaler and try again.');
  }

  function poll(req, res, next) {
    const flow = find(flows, req.body?.flowId);
    // Someone else's attempt must not end the flow of its browser, nor reveal that it exists.
    if (!flow || !ownsFlow(req, flow) || (flow.session && flow.session !== sha256(bearerToken(req)))) {
      const unknownWait = waitForUnknownFlow(req);
      if (unknownWait) return tooManyPolls(res, unknownWait);
      return res.status(400).json({ error: 'OAuth sign-in request expired. Start again.' });
    }
    const wait = waitToPoll(flow);
    if (wait) return tooManyPolls(res, wait);
    req.beatgalerOwnedOAuthPoll = true;
    let delivers = false;
    res.once('finish', () => {
      if (delivers && res.statusCode < 300) forget(flow);
    });
    // The handler that delivers the result (a session or a reauthentication) calls this right before its success answer.
    // The flow ends only once that answer has left; a pending or failed answer keeps it.
    req.beatgalerOAuthDelivering = () => {
      delivers = true;
      appendSetCookie(res, cookie(flow, '', 0));
    };
    return next();
  }

  return { start, callback, poll };
}

module.exports = { COOKIE_PREFIX, WEB_SESSION_ROUTES, createOAuthBrowserBinding, requireWebHeader, webSessionGate };
