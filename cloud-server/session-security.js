'use strict';

const { sha256String: sha256, bearerTokenOptionalRequest: bearerToken } = require('./auth-helpers');
const { assertSessionAuthorityInjected } = require('./identity-reader-guard');
const { createJsonSessionPort } = require('./identity-sessions-json');
const { createSessionAuthority, requestSession, sendSessionUnavailable } = require('./session-authority');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SESSION_COOKIE = '__Host-beatgaler_session';
const CSRF_COOKIE = '__Host-beatgaler_csrf';
const WEB_CLIENT = 'web';
const BROWSER_SESSION_SENTINEL = 'browser-cookie-session';
const ROTATED_TOKEN_PREFIX = 'sessr_';
const STATE_VERSION = 1;
const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const STATE_FILE_NAME = 'session-security-state.json';
const PUBLIC_LOGIN_ROUTES = new Set(['/auth/login', '/auth/register', '/auth/signup/verify', '/auth/signup/resend', '/auth/signup/status']);
const CSRF_EXEMPT_ROUTES = new Set(['/auth/login', '/auth/register', '/auth/signup/verify', '/auth/signup/resend', '/auth/signup/status', '/auth/session']);
const RESPONSE_AUTH_ROUTES = new Set([
  '/auth/register',
  '/auth/signup/verify',
  '/auth/signup/status',
  '/auth/login',
  '/auth/session',
  '/auth/account',
  '/auth/email/change',
  '/auth/email/change/confirm',
  '/auth/password/change',
  '/auth/mfa/setup',
  '/auth/mfa/enable',
  '/auth/mfa/disable',
  '/auth/oauth/start',
  '/auth/oauth/poll',
  '/auth/oauth/disconnect',
  '/auth/logout',
  '/auth/account/delete',
]);
const SENSITIVE_ROTATION_ROUTES = new Set(['/auth/password/change']);
const CLEAR_SESSION_ROUTES = new Set(['/auth/logout', '/auth/account/delete', '/auth/email/change/confirm']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function timingSafeTextEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function parseCookies(req) {
  const raw = String(req?.headers?.cookie || '');
  const out = Object.create(null);
  for (const pair of raw.split(';')) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (!name) continue;
    try { out[name] = decodeURIComponent(value); }
    catch { out[name] = value; }
  }
  return out;
}

function appendSetCookie(res, value) {
  const previous = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
  const items = previous == null ? [] : (Array.isArray(previous) ? previous.slice() : [String(previous)]);
  items.push(value);
  res.setHeader('Set-Cookie', items);
}

function requestHost(req) {
  return String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').trim().toLowerCase();
}

function cookieSameSite(req) {
  const origin = String(req?.headers?.origin || '').trim();
  if (!origin) return 'Strict';
  try {
    const host = requestHost(req);
    const originHost = new URL(origin).host.toLowerCase();
    return host && originHost === host ? 'Strict' : 'None';
  } catch {
    return 'None';
  }
}

function sessionCookie(token, req, maxAge = SESSION_COOKIE_MAX_AGE_SECONDS) {
  return `${SESSION_COOKIE}=${encodeURIComponent(String(token || ''))}; Path=/; Max-Age=${Math.max(0, Number(maxAge) || 0)}; HttpOnly; Secure; SameSite=${cookieSameSite(req)}`;
}

function csrfCookie(token, req, maxAge = SESSION_COOKIE_MAX_AGE_SECONDS) {
  return `${CSRF_COOKIE}=${encodeURIComponent(String(token || ''))}; Path=/; Max-Age=${Math.max(0, Number(maxAge) || 0)}; Secure; SameSite=${cookieSameSite(req)}`;
}

function clearBrowserCookies(req, res) {
  appendSetCookie(res, sessionCookie('', req, 0));
  appendSetCookie(res, csrfCookie('', req, 0));
}

function isWebClient(req) {
  const explicit = String(req?.headers?.['x-beatgaler-client'] || '').trim().toLowerCase();
  if (explicit === WEB_CLIENT) return true;
  const cookies = parseCookies(req);
  return Boolean(cookies[SESSION_COOKIE]);
}

function publicSessionId(sessionHash) {
  return `ses_${String(sessionHash || '').slice(0, 24)}`;
}

function ensureDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJsonFile(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(file, value) {
  ensureDirectory(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function normalizePersistentState(input) {
  const state = input && typeof input === 'object' ? input : {};
  return {
    version: STATE_VERSION,
    revoked_session_hashes: Array.isArray(state.revoked_session_hashes)
      ? state.revoked_session_hashes.filter(item => /^[0-9a-f]{64}$/.test(String(item)))
      : [],
    managed_session_hashes: Array.isArray(state.managed_session_hashes)
      ? state.managed_session_hashes.filter(item => /^[0-9a-f]{64}$/.test(String(item)))
      : [],
    session_meta: state.session_meta && typeof state.session_meta === 'object' && !Array.isArray(state.session_meta)
      ? state.session_meta
      : {},
  };
}

function createSessionSecurityRuntime({
  dataDir = require("./state-dir").STATE_DIR,
  now = () => Date.now(),
  randomBytes = size => crypto.randomBytes(size),
  sessions = createSessionAuthority(createJsonSessionPort({ dataDir, now })),
} = {}) {
  const stateFile = path.join(dataDir, STATE_FILE_NAME);
  const persisted = normalizePersistentState(readJsonFile(stateFile, {}));
  const revokedSessionHashes = new Set(persisted.revoked_session_hashes);
  const managedSessionHashes = new Set(persisted.managed_session_hashes);
  const sessionMeta = new Map(Object.entries(persisted.session_meta || {}));
  const rotatedAliases = new Map();
  sessions.rejectWhen(sessionHash => revokedSessionHashes.has(sessionHash));

  function saveState() {
    const meta = {};
    for (const [sessionHash, value] of sessionMeta) {
      if (!/^[0-9a-f]{64}$/.test(sessionHash) || !value || typeof value !== 'object') continue;
      meta[sessionHash] = {
        session_id: publicSessionId(sessionHash),
        user_id: String(value.user_id || ''),
        client_kind: String(value.client_kind || 'unknown'),
        installation_id: value.installation_id ? String(value.installation_id) : null,
        last_seen_at: Number(value.last_seen_at || 0) || null,
      };
    }
    atomicWriteJson(stateFile, {
      version: STATE_VERSION,
      revoked_session_hashes: [...revokedSessionHashes].sort(),
      managed_session_hashes: [...managedSessionHashes].sort(),
      session_meta: meta,
    });
  }

  function recordSessionMeta(sessionHash, req, userId = '') {
    if (!/^[0-9a-f]{64}$/.test(sessionHash)) return;
    const current = sessionMeta.get(sessionHash) || {};
    const installationId = String(req?.body?.beatgalerUserId || req?.headers?.['x-beatgaler-installation-id'] || current.installation_id || '').trim();
    const next = {
      ...current,
      session_id: publicSessionId(sessionHash),
      user_id: String(userId || current.user_id || ''),
      client_kind: isWebClient(req) ? 'web' : String(req?.headers?.['x-beatgaler-client'] || current.client_kind || 'desktop'),
      installation_id: installationId || null,
      last_seen_at: now(),
    };
    sessionMeta.set(sessionHash, next);
  }

  function augmentCorsHeaders(res) {
    if (!res || res.__beatgalerSessionCorsWrapped || typeof res.setHeader !== 'function') return;
    res.__beatgalerSessionCorsWrapped = true;
    const originalSetHeader = res.setHeader.bind(res);
    res.setHeader = (name, value) => {
      const lower = String(name || '').toLowerCase();
      if (lower === 'access-control-allow-headers') {
        const requested = String(value || '').split(',').map(item => item.trim()).filter(Boolean);
        for (const extra of ['X-BeatGaler-Client', 'X-BeatGaler-CSRF']) {
          if (!requested.some(item => item.toLowerCase() === extra.toLowerCase())) requested.push(extra);
        }
        return originalSetHeader(name, requested.join(', '));
      }
      const result = originalSetHeader(name, value);
      if (lower === 'access-control-allow-origin' && String(value || '') && String(value || '') !== '*') {
        originalSetHeader('Access-Control-Allow-Credentials', 'true');
      }
      return result;
    };
  }

  function reject(res, status, code, message) {
    return res.status(status).json({ error: message, code });
  }

  function rejectedCredential(source, cookies, code = 'SESSION_INVALID', message = 'Session invalid. Sign in again.') {
    return { ok: false, code, message, source, cookies };
  }

  // Order: the authority answers, then the session must be live. The middleware checks CSRF last.
  // On public sign-in routes only a Bearer is a credential. Cookies and rotated aliases are ignored there.
  async function resolvePresentedCredential(req, { publicRoute = false } = {}) {
    const cookies = parseCookies(req);
    const cookieToken = publicRoute ? '' : String(cookies[SESSION_COOKIE] || '').trim();
    const presentedToken = cookieToken || bearerToken(req);
    const source = cookieToken ? 'cookie' : 'bearer';
    if (!cookieToken && presentedToken === BROWSER_SESSION_SENTINEL) return rejectedCredential(source, cookies);

    const presentedHash = sha256(presentedToken);
    const aliased = !publicRoute && presentedToken.startsWith(ROTATED_TOKEN_PREFIX);
    const alias = aliased ? rotatedAliases.get(presentedHash) : null;
    const innerHash = alias ? alias.innerHash : presentedHash;
    const record = await sessions.resolve(innerHash);

    // Until E5 the rotation state can only reject. Read it after the authority answers.
    if (aliased && (!alias || rotatedAliases.get(presentedHash) !== alias)) {
      return rejectedCredential(source, cookies, 'SESSION_ROTATION_EXPIRED', 'Session rotation requires sign-in again.');
    }
    if (!record) return rejectedCredential(source, cookies);
    if (!aliased && managedSessionHashes.has(innerHash)) {
      return rejectedCredential(source, cookies, 'SESSION_ROTATED', 'Session was rotated. Sign in again.');
    }

    return {
      ok: true,
      source,
      cookies,
      presentedToken,
      presentedHash,
      innerToken: alias ? alias.innerToken : presentedToken,
      innerHash,
      userId: String(record.user_id),
      rotated: aliased,
      record,
    };
  }

  function csrfRequired(req, credential) {
    if (!credential?.ok || credential.source !== 'cookie') return false;
    const method = String(req?.method || 'GET').toUpperCase();
    if (SAFE_METHODS.has(method)) return false;
    const route = String(req?.path || req?.url || '').split('?')[0];
    return !CSRF_EXEMPT_ROUTES.has(route);
  }

  function validCsrf(req, credential) {
    const header = String(req?.headers?.['x-beatgaler-csrf'] || '').trim();
    const cookie = String(credential?.cookies?.[CSRF_COOKIE] || '').trim();
    return timingSafeTextEqual(header, cookie);
  }

  // The only session resolver: one authority query per request with a credential. Every later consumer reads the result
  // with requestSession(). `null` means there is no credential to resolve; `undefined` means this has not run.
  async function requestMiddleware(req, res, next) {
    augmentCorsHeaders(res);
    const route = String(req?.path || req?.url || '').split('?')[0];
    const web = isWebClient(req);
    const publicRoute = PUBLIC_LOGIN_ROUTES.has(route);
    req.beatgalerSessionSecurity = null;

    // Polar delivery is authenticated by its signature over the raw body.
    // Browser cookies or Bearer headers must neither grant nor block it.
    if (route === '/webhooks/polar' && String(req?.method || '').toUpperCase() === 'POST') return next();

    const hasCredential = Boolean((!publicRoute && parseCookies(req)[SESSION_COOKIE]) || bearerToken(req));
    if (!hasCredential) return next();

    let credential;
    try {
      credential = await resolvePresentedCredential(req, { publicRoute });
    } catch {
      return sendSessionUnavailable(res);
    }
    if (!credential.ok) {
      if (web && !publicRoute) clearBrowserCookies(req, res);
      return reject(res, 401, credential.code, credential.message);
    }

    if (csrfRequired(req, credential) && !validCsrf(req, credential)) {
      return reject(res, 403, 'CSRF_REQUIRED', 'CSRF validation failed. Refresh the session and retry.');
    }

    req.beatgalerSessionSecurity = credential;
    req.headers.authorization = `Bearer ${credential.innerToken}`;
    recordSessionMeta(credential.innerHash, req, credential.userId);
    return next();
  }

  function issueBrowserCookies(req, res, token) {
    const csrf = randomBytes(24).toString('base64url');
    appendSetCookie(res, sessionCookie(token, req));
    appendSetCookie(res, csrfCookie(csrf, req));
    return csrf;
  }

  function rotateSensitiveSession(req, res, payload) {
    const credential = req.beatgalerSessionSecurity;
    if (!credential?.ok) return payload;
    const alias = `${ROTATED_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const aliasHash = sha256(alias);
    const expiresAt = new Date(credential.record.expires_at).getTime();
    rotatedAliases.set(aliasHash, {
      innerToken: credential.innerToken,
      innerHash: credential.innerHash,
      userId: credential.userId,
      expiresAt,
      createdAt: now(),
    });
    managedSessionHashes.add(credential.innerHash);
    if (credential.rotated) rotatedAliases.delete(credential.presentedHash);
    recordSessionMeta(credential.innerHash, req, credential.userId);
    saveState();

    const nextPayload = { ...(payload || {}), session_rotated: true };
    if (isWebClient(req)) {
      nextPayload.csrf_token = issueBrowserCookies(req, res, alias);
      delete nextPayload.token;
      nextPayload.session_transport = 'cookie';
    } else {
      nextPayload.token = alias;
    }
    return nextPayload;
  }

  // The browser session travels only in the HttpOnly cookie. Signup activation also nests the account payload (X125).
  function cookieSessionPayload(payload, csrf) {
    const { token: _token, ...body } = payload;
    if (body.account && typeof body.account === 'object') {
      const { token: _accountToken, ...account } = body.account;
      body.account = account;
    }
    return { ...body, csrf_token: csrf, session_transport: 'cookie' };
  }

  function decorateResponse(routePath, req, res, next) {
    const originalJson = res.json.bind(res);
    res.json = payload => {
      const success = Number(res.statusCode || 200) >= 200 && Number(res.statusCode || 200) < 300;
      let nextPayload = payload;
      if (success && SENSITIVE_ROTATION_ROUTES.has(routePath)) {
        nextPayload = rotateSensitiveSession(req, res, nextPayload);
      }

      const returnedToken = success && nextPayload && typeof nextPayload.token === 'string' && nextPayload.token
        ? nextPayload.token
        : '';
      if (returnedToken) {
        // A rotated alias is not a session hash, so it has no metadata of its own.
        if (!returnedToken.startsWith(ROTATED_TOKEN_PREFIX)) {
          recordSessionMeta(sha256(returnedToken), req, String(nextPayload?.user?.id || ''));
          saveState();
        }
        if (isWebClient(req)) {
          const csrf = issueBrowserCookies(req, res, returnedToken);
          nextPayload = cookieSessionPayload(nextPayload, csrf);
        }
      } else if (success && routePath === '/auth/session' && isWebClient(req) && req.beatgalerSessionSecurity?.ok) {
        const csrf = issueBrowserCookies(req, res, req.beatgalerSessionSecurity.presentedToken);
        nextPayload = cookieSessionPayload(nextPayload, csrf);
      }

      if (success && CLEAR_SESSION_ROUTES.has(routePath) && req.beatgalerSessionSecurity?.ok) {
        const hash = req.beatgalerSessionSecurity.innerHash;
        revokedSessionHashes.add(hash);
        managedSessionHashes.delete(hash);
        if (req.beatgalerSessionSecurity.rotated) rotatedAliases.delete(req.beatgalerSessionSecurity.presentedHash);
        saveState();
        if (isWebClient(req)) clearBrowserCookies(req, res);
      }

      if (!success && Number(res.statusCode || 0) === 401 && isWebClient(req) && !PUBLIC_LOGIN_ROUTES.has(routePath)) {
        clearBrowserCookies(req, res);
      }
      if (typeof res.setHeader === 'function') res.setHeader('Cache-Control', 'no-store');
      return originalJson(nextPayload);
    };
    next();
  }

  function requireManagedRequest(req, res) {
    const credential = requestSession(req);
    if (!credential) {
      reject(res, 401, 'SESSION_REQUIRED', 'Session expired. Sign in again.');
      return null;
    }
    return credential;
  }

  async function listSessions(req, res) {
    const credential = requireManagedRequest(req, res);
    if (!credential) return;
    let rows;
    try {
      rows = await sessions.list(credential.userId);
    } catch {
      return sendSessionUnavailable(res);
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      ok: true,
      sessions: rows.filter(row => !revokedSessionHashes.has(row.session_key_hash)).map(row => {
        const meta = sessionMeta.get(row.session_key_hash) || {};
        return {
          id: publicSessionId(row.session_key_hash),
          current: row.session_key_hash === credential.innerHash,
          created_at: new Date(row.created_at).toISOString(),
          expires_at: new Date(row.expires_at).toISOString(),
          last_seen_at: meta.last_seen_at ? new Date(Number(meta.last_seen_at)).toISOString() : null,
          client_kind: String(meta.client_kind || 'unknown'),
          installation_id: meta.installation_id ? String(meta.installation_id) : null,
        };
      }),
    });
  }

  // Runs after the authority confirms the revocation. Until E5 the local list also rejects these hashes.
  function markRevoked(hashes) {
    const before = {
      revoked: new Set(revokedSessionHashes),
      managed: new Set(managedSessionHashes),
      aliases: new Map(rotatedAliases),
    };
    for (const hash of hashes) {
      revokedSessionHashes.add(hash);
      managedSessionHashes.delete(hash);
    }
    for (const [aliasHash, alias] of rotatedAliases) if (revokedSessionHashes.has(alias.innerHash)) rotatedAliases.delete(aliasHash);
    try { saveState(); }
    catch (error) {
      revokedSessionHashes.clear();
      for (const hash of before.revoked) revokedSessionHashes.add(hash);
      managedSessionHashes.clear();
      for (const hash of before.managed) managedSessionHashes.add(hash);
      rotatedAliases.clear();
      for (const [hash, alias] of before.aliases) rotatedAliases.set(hash, alias);
      throw error;
    }
  }

  async function revokeOne(req, res) {
    const credential = requireManagedRequest(req, res);
    if (!credential) return;
    const targetId = String(req?.body?.session_id || req?.body?.sessionId || '').trim();
    let targetHash;
    try {
      const rows = await sessions.list(credential.userId);
      targetHash = rows.find(row => publicSessionId(row.session_key_hash) === targetId)?.session_key_hash;
      if (targetHash) await sessions.revoke({ userId: credential.userId, sessionHash: targetHash });
    } catch {
      return sendSessionUnavailable(res);
    }
    if (!targetHash) return reject(res, 404, 'SESSION_NOT_FOUND', 'Session was not found.');
    markRevoked([targetHash]);
    const currentRevoked = targetHash === credential.innerHash;
    if (currentRevoked && isWebClient(req)) clearBrowserCookies(req, res);
    return res.json({ ok: true, revoked_session_id: targetId, current_revoked: currentRevoked });
  }

  async function revokeAll(req, res) {
    const credential = requireManagedRequest(req, res);
    if (!credential) return;
    let rows;
    try {
      rows = await sessions.list(credential.userId);
      await sessions.revokeAll({ userId: credential.userId });
    } catch {
      return sendSessionUnavailable(res);
    }
    markRevoked(rows.map(row => row.session_key_hash));
    if (isWebClient(req)) clearBrowserCookies(req, res);
    return res.json({ ok: true, revoked_count: rows.length, current_revoked: true });
  }

  return {
    requestMiddleware,
    decorateResponse,
    listSessions,
    revokeOne,
    revokeAll,
    publicSessionId,
    isRevoked: hash => revokedSessionHashes.has(hash),
    close: markRevoked,
    _test: {
      clearBrowserCookies,
      resolvePresentedCredential,
      rotateSensitiveSession,
      stateFile,
      revokedSessionHashes,
      managedSessionHashes,
      rotatedAliases,
      sessionMeta,
      saveState,
    },
  };
}

function wrapSessionSecurityUse(routePathOrHandlers, handlers) {
  const { app, next, ctx } = this;
  const runtime = ctx?.entries.sessionSecurity?.runtime;
  const state = ctx?.state.get(app) || {};
  if (runtime && !state.sessionSecurityMiddlewareAttached) {
    ctx.state.set(app, { ...state, sessionSecurityMiddlewareAttached: true });
    next(runtime.requestMiddleware);
  }
  return next(routePathOrHandlers, ...handlers);
}

function installSessionSecurity(ctx, { express, ...options } = {}) {
  if (!ctx?.entries || ctx.entries.sessionSecurity) return ctx?.entries?.sessionSecurity?.runtime || null;
  assertSessionAuthorityInjected('session-security', options.sessions);
  const entry = ctx.entries.sessionSecurity = {};
  const runtime = createSessionSecurityRuntime(options);
  entry.runtime = runtime;
  entry.json = options => express.json(options);
  return runtime;
}

function wrapSessionSecurityPost(routePath, handlers) {
  const { app, next, ctx } = this;
  const entry = ctx?.entries.sessionSecurity;
  const runtime = entry?.runtime;
  if (!runtime) return next(routePath, ...handlers);

  const state = ctx.state.get(app) || {};
  if (!state.sessionSecurityRoutesInstalled) {
    ctx.state.set(app, { ...state, sessionSecurityRoutesInstalled: true });
    next('/auth/sessions', (req, res) => runtime.listSessions(req, res));
    next('/auth/sessions/revoke', entry.json({ limit: '16kb' }), (req, res) => runtime.revokeOne(req, res));
    next('/auth/sessions/revoke-all', (req, res) => runtime.revokeAll(req, res));
  }

  if (RESPONSE_AUTH_ROUTES.has(routePath)) {
    return next(routePath, function decorateSessionResponse(req, res, next) {
      return runtime.decorateResponse(routePath, req, res, next);
    }, ...handlers);
  }
  return next(routePath, ...handlers);
}

module.exports = {
  appendSetCookie, bearerToken, isWebClient, parseCookies, requestHost,
  installSessionSecurity,
  wrapSessionSecurityUse,
  wrapSessionSecurityPost,
  createSessionSecurityRuntime,
  SESSION_COOKIE,
  CSRF_COOKIE,
  BROWSER_SESSION_SENTINEL,
  ROTATED_TOKEN_PREFIX,
};
