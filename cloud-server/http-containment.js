"use strict";

const { requiredEnv } = require('./runtime-env');
const { bearerTokenRequiredRequest: bearerToken, accountsDataPath } = require("./auth-helpers");
const { assertIdentityReaderInjected, assertSessionAuthorityInjected } = require("./identity-reader-guard");
const { createJsonSessionPort } = require("./identity-sessions-json");
const { createSessionAuthority, installationRefusal, requestSession, sendSessionUnavailable } = require("./session-authority");
const fs = require("fs");
const path = require("path");

const FILE_UPLOAD_LIMIT_BYTES = 1_990_000_000;
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;
const DEFAULT_UPLOAD_WINDOW_MS = 60_000;
const DEFAULT_UPLOAD_REQUESTS_PER_WINDOW = 30;
const DEFAULT_UPLOAD_CONCURRENCY = 2;
const OAUTH_GUARD_TTL_MS = 10 * 60 * 1000;

const UPLOAD_ROUTES = new Set(["/metadata/artwork", "/beats/upload", "/projects/upload", "/cloud-files/upload"]);
const BODY_OWNER_ROUTES = new Set(["/metadata/upsert", "/library/artwork"]);
const INSTALLATION_POST_ROUTES = new Set([
  "/events/ticket", "/telegram/connect/start", "/telegram/disconnect",
  "/beats/delete-topic", "/beats/delete-topics-batch",
]);
const INSTALLATION_GET_ROUTES = new Set(["/telegram/connect/status"]);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return fallback; }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-authz`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function requestIp(req) {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function sendJson(res, status, error, extra = {}) {
  return res.status(status).json({ error, ...extra });
}

function createHttpContainment(options = {}) {
  const dataDir = options.dataDir || require("./state-dir").STATE_DIR;
  const env = options.env || requiredEnv();
  const now = options.now || (() => Date.now());
  const { readIdentity = () => null, sessions = createSessionAuthority(createJsonSessionPort({ dataDir, now })) } = options;
  const { installations } = sessions;
  const accountsFile = accountsDataPath(dataDir);
  const cloudFile = path.join(dataDir, "cloud-data.json");
  // With PostgreSQL authority, this file only holds the OAuth guards. Only the JSON adapter uses its session entries.
  const bindingsFile = path.join(dataDir, "authz-session-bindings.json");
  const uploadWindowMs = Math.max(1_000, Number(env.BEATGALER_UPLOAD_RATE_WINDOW_MS || DEFAULT_UPLOAD_WINDOW_MS));
  const uploadRequestsPerWindow = Math.max(1, Number(env.BEATGALER_UPLOAD_RATE_MAX || DEFAULT_UPLOAD_REQUESTS_PER_WINDOW));
  const uploadConcurrency = Math.max(1, Number(env.BEATGALER_UPLOAD_CONCURRENCY || DEFAULT_UPLOAD_CONCURRENCY));
  const rateBuckets = new Map();
  const activeUploads = new Map();

  function accountsData() { return readJson(accountsFile, { users: [] }); }
  // Modo PG virtual: índice del almacén confirmado (copias); modo JSON: lectura actual del archivo.
  function userById(id) {
    const identity = readIdentity();
    if (identity) return identity.userById(id);
    return (accountsData().users || []).find(user => String(user?.id || "") === String(id)) || null;
  }
  function userByEmail(email) {
    const identity = readIdentity();
    const normalized = String(email || "").trim().toLowerCase();
    if (identity) return identity.userByEmail(normalized);
    return (accountsData().users || []).find(user => String(user?.email || "").trim().toLowerCase() === normalized) || null;
  }
  function cloudData() { return readJson(cloudFile, { beatTopics: {} }); }
  function authzData() { return readJson(bindingsFile, {}); }
  function saveAuthz(data) { writeJsonAtomic(bindingsFile, data); }

  function authenticate(req, res) {
    const session = requestSession(req);
    const user = session && userById(session.userId);
    if (!user) { sendJson(res, 401, "Session expired. Sign in again."); return null; }
    return { key: session.innerHash, session: session.record, user };
  }

  function sendInstallationFailure(res, error) {
    const refusal = installationRefusal(error);
    if (refusal) return sendJson(res, refusal.status, refusal.message);
    return sendJson(res, 503, "Authorization claim coordination is unavailable. Try again shortly.");
  }

  // This read only answers early: the command that links the installation decides its owner.
  // Returns null if it has no owner. Answers and returns undefined if the authority cannot tell.
  async function readOwner(res, installationId) {
    if (!installationId) return null;
    try { return await installations.owner(installationId); }
    catch (error) { sendInstallationFailure(res, error); return undefined; }
  }

  // The request's session already says whether its user owns its installation. Only another ID needs a read.
  async function ownerForSession(res, auth, installationId) {
    const { installation_id: own, installation_linked_at: linkedAt } = auth.session;
    return own === installationId && linkedAt ? String(auth.user.id) : readOwner(res, installationId);
  }

  function findLoginUser(req) {
    const identifier = String(req.body?.email || req.body?.identifier || "").trim().toLowerCase();
    if (!identifier) return null;
    return userByEmail(identifier);
  }

  function authorizeSessionInstallation(req, res, { upload = false } = {}) {
    const auth = req.beatgalerPreAuth || authenticate(req, res);
    if (!auth) { if (upload) cleanupUploadedFile(req); return null; }
    const { installation_id: installationId, installation_linked_at: linkedAt } = auth.session;
    // Only the JSON adapter stores an association that can expire before its session.
    if (auth.session.installation_expired) {
      sendJson(res, 401, "Session expired. Sign in again."); return null;
    }
    if (!installationId) {
      if (upload) cleanupUploadedFile(req);
      sendJson(res, 403, "This session is not bound to an authorized BeatGaler installation. Sign in again."); return null;
    }
    if (!linkedAt) {
      if (upload) cleanupUploadedFile(req);
      sendJson(res, 403, "This installation is not authorized for the signed-in account."); return null;
    }
    const tenantId = String(auth.user.id);
    req.body = req.body || {};
    req.body.beatgalerUserId = installationId;
    req.beatgalerAuthorizedUserId = tenantId;
    req.beatgalerAuthorizedTenantId = tenantId;
    req.beatgalerAuthorizedInstallationId = installationId;
    return { auth, installationId, tenantId };
  }

  async function guardRegisterInstallation(req, res, next) {
    const installationId = String(req.body?.beatgalerUserId || "").trim();
    const ownerId = await readOwner(res, installationId);
    if (ownerId === undefined) return;
    if (ownerId) return sendJson(res, 403, "This installation is already owned by another BeatGaler account.");
    next();
  }

  async function guardLoginInstallation(req, res, next) {
    const installationId = String(req.body?.beatgalerUserId || "").trim();
    const ownerId = await readOwner(res, installationId);
    if (ownerId === undefined) return;
    const candidate = ownerId && findLoginUser(req);
    if (candidate && String(candidate.id) !== ownerId) return sendJson(res, 403, "This installation belongs to another BeatGaler account.");
    next();
  }

  async function guardSessionRebind(req, res, next) {
    const auth = authenticate(req, res);
    if (!auth) return;
    const installationId = String(req.body?.beatgalerUserId || req.headers?.["x-beatgaler-installation-id"] || "").trim();
    const ownerId = await ownerForSession(res, auth, installationId);
    if (ownerId === undefined) return;
    if (ownerId && ownerId !== String(auth.user.id)) return sendJson(res, 403, "This installation belongs to another BeatGaler account.");
    next();
  }

  // `sessionHash` is the session that started the flow, or null.
  function rememberOAuthGuard(state, flowId, installationId, { expectedOwnerId, existingProviderLogin, sessionHash }) {
    const bindings = authzData();
    const record = {
      installationId: String(installationId),
      expectedOwnerId: expectedOwnerId ? String(expectedOwnerId) : null,
      existingProviderLogin: Boolean(existingProviderLogin),
      ...(sessionHash && { sessionHash }),
      flowId: String(flowId || ""),
      state: String(state || ""),
      expiresAt: now() + OAUTH_GUARD_TTL_MS,
    };
    bindings[`oauth:${state}`] = record;
    if (flowId) bindings[`oauth-flow:${flowId}`] = record;
    saveAuthz(bindings);
  }

  function markOAuthFlow(flowId, outcome) {
    if (!flowId) return;
    const bindings = authzData();
    const key = `oauth-flow:${flowId}`;
    if (bindings[key]) { bindings[key] = { ...bindings[key], ...outcome }; saveAuthz(bindings); }
  }

  async function guardOAuthStart(req, res, next) {
    const installationId = String(req.body?.beatgalerUserId || "").trim();
    let expectedOwnerId = null;
    let existingProviderLogin = false;
    let sessionHash = null;
    let ownerId;
    if (bearerToken(req)) {
      const auth = authenticate(req, res);
      if (!auth) return;
      sessionHash = auth.key;
      expectedOwnerId = String(auth.user.id);
      ownerId = await ownerForSession(res, auth, installationId);
    } else ownerId = await readOwner(res, installationId);
    if (ownerId === undefined) return;
    if (installationId) {
      try { await installations.check({ installationId, userId: expectedOwnerId || ownerId }); }
      catch (error) { return sendInstallationFailure(res, error); }
    }
    if (expectedOwnerId) {
      if (ownerId && ownerId !== expectedOwnerId) return sendJson(res, 403, "This installation belongs to another BeatGaler account.");
    } else if (ownerId) {
      // A returning user's previous session may have expired. Let the same
      // provider prove account ownership again, never a different provider.
      const provider = String(req.body?.provider || "").trim().toLowerCase();
      const owner = userById(ownerId);
      if (!owner || !owner.providers?.[provider]?.id) {
        return sendJson(res, 403, "This installation is already linked. Sign in using its connected provider.");
      }
      expectedOwnerId = String(owner.id);
      existingProviderLogin = true;
    }
    const originalJson = res.json.bind(res);
    res.json = payload => {
      if (Number(res.statusCode || 200) < 300 && payload?.authorization_url && payload?.flow_id && installationId) {
        try {
          const state = new URL(payload.authorization_url).searchParams.get("state");
          if (state) rememberOAuthGuard(state, payload.flow_id, installationId, { expectedOwnerId, existingProviderLogin, sessionHash });
        } catch {}
      }
      return originalJson(payload);
    };
    next();
  }

  // The provider callback can create an account, so the flow reserves the installation before contacting the provider.
  // Only this function releases it, after the handler ends. The client closing the connection releases nothing.
  function guardOAuthCallback(handler) {
    return async function oauthCallback(req, res, next) {
      const state = String(req.query?.state || "").trim();
      const bindings = authzData();
      const key = `oauth:${state}`;
      const guard = bindings[key];
      if (!guard || Number(guard.expiresAt || 0) <= now()) return res.status(400).send("BeatGaler sign-in request expired. Return to BeatGaler and try again.");
      delete bindings[key]; saveAuthz(bindings);

      const reservation = { installationId: guard.installationId, token: `oauth:${guard.flowId}` };
      let release = true; // An uncertain COMMIT may have made the reservation.
      try {
        let outcome;
        try {
          outcome = await installations.reserve({ ...reservation, userId: guard.expectedOwnerId });
        } catch (error) {
          // `state` is already used, so this flow cannot continue even if the authority recovers.
          markOAuthFlow(guard.flowId, installationRefusal(error) ? { blocked: true } : { ended: true });
          return sendInstallationFailure(res, error);
        }
        release = outcome === "reserved";
        if (outcome === "conflict") {
          markOAuthFlow(guard.flowId, { blocked: true });
          return res.status(403).send(guard.expectedOwnerId
            ? "This BeatGaler installation changed ownership during sign-in. Start again."
            : "This BeatGaler installation was claimed during sign-in. Start again.");
        }
        if (outcome === "busy") {
          markOAuthFlow(guard.flowId, { blocked: true });
          return sendInstallationFailure(res, { code: "INSTALLATION_CLAIM_BUSY" });
        }
        // Secure re-login: OAuth provider identity MUST map to the same owner.
        // The actual identity is not known until the provider callback completes.
        if (guard.expectedOwnerId && guard.existingProviderLogin) {
          req.beatgalerOAuthExpectedOwnerId = String(guard.expectedOwnerId);
        }
        // If the expected owner has the installation, nothing was reserved and the token can only confirm that link.
        req.beatgalerInstallationReservation = reservation;
        // Required after the provider answers, before any change to an account: the fetch patch in
        // auth-public-registration-hardening and the core both call it (`renewRequestInstallation`). The provider can
        // take longer than the reservation lasts.
        req.beatgalerRenewInstallation = () => installations.renew({ ...reservation, userId: guard.expectedOwnerId });
        return await handler(req, res, next);
      } finally {
        // If this fails, the reservation expires on its own.
        if (release) await installations.release(reservation).catch(() => {});
      }
    };
  }

  function guardOAuthPoll(req, res, next) {
    const flowId = String(req.body?.flowId || "").trim();
    const key = `oauth-flow:${flowId}`;
    const bindings = authzData();
    const guard = bindings[key];
    if (!guard || Number(guard.expiresAt || 0) <= now()) return sendJson(res, 400, "OAuth sign-in request expired. Start again.");
    if (guard.blocked || guard.ended) {
      // Only the session that started the flow, if any, can consume its result.
      if (guard.sessionHash && requestSession(req)?.innerHash !== guard.sessionHash) return res.json({ ok: true, pending: true });
      delete bindings[key]; saveAuthz(bindings);
      if (guard.ended) return sendJson(res, 400, "OAuth sign-in request expired. Start again.");
      return sendJson(res, 403, "This BeatGaler installation changed ownership during sign-in. Start again.");
    }
    req.body = req.body || {};
    req.body.beatgalerUserId = String(guard.installationId);
    // Collection checks the existing binding and consumes only a delivered result.
    req.beatgalerOAuthExpiresAt = Number(guard.expiresAt);
    let completed = false;
    const originalJson = res.json.bind(res);
    res.json = payload => {
      completed = !payload?.pending;
      return originalJson(payload);
    };
    // A 503 (session authority or durability barrier) did not deliver the result, so the client can poll again.
    res.once("finish", () => {
      if (!completed || Number(res.statusCode || 200) === 429 || Number(res.statusCode || 200) >= 500) return;
      // The response has already left. The guard expires on its own if this cleanup fails.
      try { const latest = authzData(); delete latest[key]; saveAuthz(latest); } catch {}
    });
    next();
  }

  async function logoutSession(req, res, next) {
    const auth = authenticate(req, res);
    if (!auth) return;
    req.body = req.body || {};
    let installationId = auth.session.installation_id;
    if (!installationId) {
      const requested = String(req.body.beatgalerUserId || req.headers?.["x-beatgaler-installation-id"] || "").trim();
      try {
        if (requested && await installations.owner(requested) === String(auth.user.id)) installationId = requested;
      } catch (error) {
        // An invalid ID cannot be linked, so it must not prevent the logout.
        if (!installationRefusal(error)) return sendSessionUnavailable(res);
      }
    }
    if (installationId) req.body.beatgalerUserId = installationId;
    else delete req.body.beatgalerUserId;
    next();
  }

  function preUpload(req, res, next) {
    const auth = authenticate(req, res);
    if (!auth) return;
    req.beatgalerPreAuth = auth;
    if (!authorizeSessionInstallation(req, res)) return;
    const contentLength = Number(req.headers?.["content-length"] || 0);
    if (Number.isFinite(contentLength) && contentLength > FILE_UPLOAD_LIMIT_BYTES) return sendJson(res, 413, "FILE_TOO_LARGE: BeatGaler single-file limit is 1.99 GB.", { max_bytes: FILE_UPLOAD_LIMIT_BYTES });
    const keys = [`ip:${requestIp(req)}`, `account:${auth.user.id}`, `tenant:${req.beatgalerAuthorizedTenantId}`];
    const stamp = now();
    for (const key of keys) {
      let bucket = rateBuckets.get(key);
      if (!bucket || stamp - bucket.startedAt >= uploadWindowMs) bucket = { startedAt: stamp, count: 0 };
      bucket.count += 1; rateBuckets.set(key, bucket);
      if (bucket.count > uploadRequestsPerWindow) return sendJson(res, 429, "Too many upload requests. Please retry shortly.");
    }
    const concurrencyKey = `tenant:${req.beatgalerAuthorizedTenantId}`;
    const active = Number(activeUploads.get(concurrencyKey) || 0);
    if (active >= uploadConcurrency) return sendJson(res, 429, "Too many uploads are already in progress. Please wait for one to finish.");
    activeUploads.set(concurrencyKey, active + 1);
    let released = false;
    const release = () => {
      if (released) return; released = true;
      const current = Number(activeUploads.get(concurrencyKey) || 0);
      if (current <= 1) activeUploads.delete(concurrencyKey); else activeUploads.set(concurrencyKey, current - 1);
    };
    res.once("finish", release); res.once("close", release); next();
  }

  function cleanupUploadedFile(req) { if (req.file?.path) fs.unlink(req.file.path, () => {}); }

  function postUpload(req, res, next) {
    if (req.file && Number(req.file.size || 0) > FILE_UPLOAD_LIMIT_BYTES) {
      cleanupUploadedFile(req);
      return sendJson(res, 413, "FILE_TOO_LARGE: BeatGaler single-file limit is 1.99 GB.", { max_bytes: FILE_UPLOAD_LIMIT_BYTES });
    }
    if (!req.beatgalerAuthorizedInstallationId && !authorizeSessionInstallation(req, res, { upload: true })) return;
    req.body = req.body || {}; req.body.beatgalerUserId = req.beatgalerAuthorizedInstallationId; next();
  }

  function bodyOwner(req, res, next) { if (authorizeSessionInstallation(req, res)) next(); }
  function installationOwner(req, res, next) { if (authorizeSessionInstallation(req, res)) next(); }

  function beatTopicOwner(req, res, next) {
    const authz = authorizeSessionInstallation(req, res);
    if (!authz) return;
    const beatId = String(req.body?.beatId || "").trim();
    const hintedTopicId = Number(req.body?.telegramTopicId || 0);
    if (!beatId) return sendJson(res, 400, "beatId is required.");
    if (Number.isFinite(hintedTopicId) && hintedTopicId > 0) {
      const current = cloudData().beatTopics?.[`${authz.installationId}:${beatId}`];
      if (!current || Number(current.messageThreadId || 0) !== hintedTopicId) return sendJson(res, 403, "This topic does not belong to the requested BeatGaler object.");
    }
    next();
  }

  function registrationGate(_req, res, next) {
    if (String(env.BEATGALER_PUBLIC_REGISTRATION || "") !== "1") return sendJson(res, 503, "Public registration is temporarily unavailable.");
    next();
  }

  function legacyLibraryUpsert(_req, res) {
    return sendJson(res, 410, "Legacy server-side library index upload is disabled. Use the active Galer Cloud session.");
  }

  return {
    preUpload, postUpload, bodyOwner, installationOwner, beatTopicOwner, registrationGate,
    guardRegisterInstallation, guardLoginInstallation, guardSessionRebind, guardOAuthStart, guardOAuthCallback, guardOAuthPoll, logoutSession,
    legacyLibraryUpsert, authenticate,
    authorizeInstallation: authorizeSessionInstallation, authorizeSessionInstallation,
    constants: { FILE_UPLOAD_LIMIT_BYTES, uploadWindowMs, uploadRequestsPerWindow, uploadConcurrency },
  };
}

function installHttpContainment(ctx, options = {}) {
  if (!ctx?.entries || ctx.entries.httpContainment) return;
  assertIdentityReaderInjected("http-containment", options);
  assertSessionAuthorityInjected("http-containment", options.sessions);
  ctx.entries.httpContainment = {};
  ctx.entries.httpContainment.containment = createHttpContainment(options);
}

function wrapHttpContainmentPost(routePath, handlers) {
  const { next, ctx } = this;
  const containment = ctx?.entries.httpContainment?.containment;
  if (!containment) return next(routePath, ...handlers);
  if (routePath === "/library/upsert") return next(routePath, containment.legacyLibraryUpsert);
  if (routePath === "/auth/register") return next(routePath, containment.registrationGate, containment.guardRegisterInstallation, ...handlers);
  if (routePath === "/auth/login") return next(routePath, containment.guardLoginInstallation, ...handlers);
  if (routePath === "/auth/session") return next(routePath, containment.guardSessionRebind, ...handlers);
  if (routePath === "/auth/oauth/start") return next(routePath, containment.guardOAuthStart, ...handlers);
  if (routePath === "/auth/oauth/poll") return next(routePath, containment.guardOAuthPoll, ...handlers);
  if (routePath === "/auth/logout") return next(routePath, containment.logoutSession, ...handlers);
  if (UPLOAD_ROUTES.has(routePath) && handlers.length >= 2) return next(routePath, containment.preUpload, handlers[0], containment.postUpload, ...handlers.slice(1));
  if (BODY_OWNER_ROUTES.has(routePath)) return next(routePath, containment.bodyOwner, ...handlers);
  if (routePath === "/beats/delete-topic") return next(routePath, containment.beatTopicOwner, ...handlers);
  if (INSTALLATION_POST_ROUTES.has(routePath)) return next(routePath, containment.installationOwner, ...handlers);
  return next(routePath, ...handlers);
}

function wrapHttpContainmentGet(routePath, handlers) {
  const { next, ctx } = this;
  const containment = ctx?.entries.httpContainment?.containment;
  if (!containment) return next(routePath, ...handlers);
  if (routePath === "/auth/oauth/:provider/callback") return next(routePath, ...handlers.slice(0, -1), containment.guardOAuthCallback(handlers.at(-1)));
  if (INSTALLATION_GET_ROUTES.has(routePath)) return next(routePath, containment.installationOwner, ...handlers);
  return next(routePath, ...handlers);
}

module.exports = { FILE_UPLOAD_LIMIT_BYTES, createHttpContainment, installHttpContainment, wrapHttpContainmentPost, wrapHttpContainmentGet };
