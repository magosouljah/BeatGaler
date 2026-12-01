"use strict";

const { requiredEnv } = require('./runtime-env');
const { bearerTokenRequiredRequest: bearerToken, accountsDataPath } = require("./auth-helpers");
const { assertIdentityReaderInjected } = require("./identity-reader-guard");
const { SESSION_TTL_MS, requestSession } = require("./session-authority");
const crypto = require("crypto");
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

function sessionKey(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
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
  const { readIdentity = () => null } = options;
  const accountsFile = accountsDataPath(dataDir);
  const cloudFile = path.join(dataDir, "cloud-data.json");
  const bindingsFile = path.join(dataDir, "authz-session-bindings.json");
  const uploadWindowMs = Math.max(1_000, Number(env.BEATGALER_UPLOAD_RATE_WINDOW_MS || DEFAULT_UPLOAD_WINDOW_MS));
  const uploadRequestsPerWindow = Math.max(1, Number(env.BEATGALER_UPLOAD_RATE_MAX || DEFAULT_UPLOAD_REQUESTS_PER_WINDOW));
  const uploadConcurrency = Math.max(1, Number(env.BEATGALER_UPLOAD_CONCURRENCY || DEFAULT_UPLOAD_CONCURRENCY));
  const rateBuckets = new Map();
  const activeUploads = new Map();
  const pendingInstallationClaims = new Map();
  const installationClaimCoordinator = options.installationClaimCoordinator || null;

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
  function cloudData() { return readJson(cloudFile, { linkedAccounts: {}, beatTopics: {} }); }
  function authzData() { return readJson(bindingsFile, {}); }
  function saveAuthz(data) { writeJsonAtomic(bindingsFile, data); }

  function authenticate(req, res) {
    const session = requestSession(req);
    const user = session && userById(session.userId);
    if (!user) { sendJson(res, 401, "Session expired. Sign in again."); return null; }
    return { key: session.innerHash, session: session.record, user };
  }

  function linkedAccount(installationId) {
    const link = cloudData().linkedAccounts?.[String(installationId || "")] || null;
    if (!link) return null;
    // An owner-approved SQL account reset can leave old installation bindings
    // in the persistent compatibility snapshot. Those records do not establish
    // ownership once their BeatGaler account no longer exists. Never let an
    // orphaned link block new X/Google sign-in or an installation claim.
    const ownerId = String(link.beatgalerAccountId || "");
    if (!ownerId || !userById(ownerId)) return null;
    return link;
  }

  function findLoginUser(req) {
    const identifier = String(req.body?.email || req.body?.identifier || "").trim().toLowerCase();
    if (!identifier) return null;
    return userByEmail(identifier);
  }

  async function reserveInstallationClaim(res, installationId, claimant) {
    const id = String(installationId || "").trim();
    if (!id) return true;

    if (installationClaimCoordinator) {
      let releaseClaim;
      try {
        releaseClaim = await installationClaimCoordinator.tryAcquire(id, claimant);
      } catch {
        sendJson(res, 503, "Authorization claim coordination is unavailable. Try again shortly.");
        return false;
      }
      if (!releaseClaim) {
        sendJson(res, 403, "This installation is already being claimed by another authenticated flow. Try again.");
        return false;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        void Promise.resolve(releaseClaim()).catch(() => {});
      };
      res.once("finish", release);
      res.once("close", release);
      return true;
    }

    const current = pendingInstallationClaims.get(id);
    if (current) {
      sendJson(res, 403, "This installation is already being claimed by another authenticated flow. Try again.");
      return false;
    }
    const marker = { claimant: String(claimant || "unknown"), startedAt: now() };
    pendingInstallationClaims.set(id, marker);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (pendingInstallationClaims.get(id) === marker) pendingInstallationClaims.delete(id);
    };
    res.once("finish", release);
    res.once("close", release);
    return true;
  }

  // `session` ({ hash, userId, expiresAt }) is already confirmed by the authority. Its owner must own the installation.
  function bindSessionInstallation(session, installationId) {
    const id = String(installationId || "").trim();
    if (!session?.hash || !session.userId || !id) return false;
    const cloudAccount = linkedAccount(id);
    if (!cloudAccount || String(cloudAccount.beatgalerAccountId || "") !== String(session.userId)) return false;
    const bindings = authzData();
    bindings[session.hash] = { installationId: id, tenantId: String(session.userId), boundAt: now(), expiresAt: session.expiresAt };
    saveAuthz(bindings);
    return true;
  }

  // The successful response contains either this request's session or a new one from a committed `issue`.
  function confirmedSession(req, payload) {
    const own = requestSession(req);
    // A response can return the credential the client presented. After a rotation it is an alias of the same session.
    const token = String(own && payload.token === own.presentedToken ? own.innerToken : payload.token || own?.innerToken || "");
    if (!token) return null;
    const hash = sessionKey(token);
    if (own?.innerHash !== hash) return { hash, userId: String(payload.user.id), expiresAt: now() + SESSION_TTL_MS };
    if (own.userId !== String(payload.user.id)) return null;
    return { hash, userId: own.userId, expiresAt: new Date(own.record.expires_at).getTime() };
  }

  function authorizeSessionInstallation(req, res, { upload = false } = {}) {
    const auth = req.beatgalerPreAuth || authenticate(req, res);
    if (!auth) { if (upload) cleanupUploadedFile(req); return null; }
    const binding = authzData()?.[auth.key] || null;
    const installationId = String(binding?.installationId || auth.session?.installationId || "").trim();
    const tenantId = String(binding?.tenantId || auth.session?.tenantId || auth.user.id || "").trim();
    if (binding && Number(binding.expiresAt || 0) > 0 && Number(binding.expiresAt) <= now()) {
      sendJson(res, 401, "Session expired. Sign in again."); return null;
    }
    if (!installationId || !tenantId || tenantId !== String(auth.user.id || "")) {
      if (upload) cleanupUploadedFile(req);
      sendJson(res, 403, "This session is not bound to an authorized BeatGaler installation. Sign in again."); return null;
    }
    const account = linkedAccount(installationId);
    if (!account || String(account.beatgalerAccountId || "") !== String(auth.user.id || "")) {
      if (upload) cleanupUploadedFile(req);
      sendJson(res, 403, "This installation is not authorized for the signed-in account."); return null;
    }
    req.body = req.body || {};
    req.body.beatgalerUserId = installationId;
    req.beatgalerAuthorizedUserId = String(auth.user.id);
    req.beatgalerAuthorizedTenantId = tenantId;
    req.beatgalerAuthorizedInstallationId = installationId;
    return { auth, account, installationId, tenantId };
  }

  async function guardRegisterInstallation(req, res, next) {
    const installationId = String(req.body?.beatgalerUserId || "").trim();
    if (installationId && linkedAccount(installationId)) return sendJson(res, 403, "This installation is already owned by another BeatGaler account.");
    if (!(await reserveInstallationClaim(res, installationId, `register:${String(req.body?.email || "").trim().toLowerCase()}`))) return;
    next();
  }

  async function guardLoginInstallation(req, res, next) {
    const installationId = String(req.body?.beatgalerUserId || "").trim();
    const current = linkedAccount(installationId);
    if (!installationId) return next();
    const candidate = findLoginUser(req);
    if (current) {
      if (candidate && String(current.beatgalerAccountId || "") !== String(candidate.id || "")) return sendJson(res, 403, "This installation belongs to another BeatGaler account.");
      return next();
    }
    if (!(await reserveInstallationClaim(res, installationId, candidate?.id || `login:${String(req.body?.email || req.body?.identifier || "").trim().toLowerCase()}`))) return;
    next();
  }

  async function guardSessionRebind(req, res, next) {
    const auth = authenticate(req, res);
    if (!auth) return;
    const installationId = String(req.body?.beatgalerUserId || req.headers?.["x-beatgaler-installation-id"] || "").trim();
    const current = linkedAccount(installationId);
    if (current && String(current.beatgalerAccountId || "") !== String(auth.user.id || "")) return sendJson(res, 403, "This installation belongs to another BeatGaler account.");
    if (!current && !(await reserveInstallationClaim(res, installationId, auth.user.id))) return;
    next();
  }

  function rememberOAuthGuard(state, flowId, installationId, expectedOwnerId, existingProviderLogin = false) {
    const bindings = authzData();
    const record = {
      installationId: String(installationId),
      expectedOwnerId: expectedOwnerId ? String(expectedOwnerId) : null,
      existingProviderLogin: Boolean(existingProviderLogin),
      flowId: String(flowId || ""),
      state: String(state || ""),
      expiresAt: now() + OAUTH_GUARD_TTL_MS,
    };
    bindings[`oauth:${state}`] = record;
    if (flowId) bindings[`oauth-flow:${flowId}`] = record;
    saveAuthz(bindings);
  }

  function markOAuthFlowBlocked(flowId) {
    if (!flowId) return;
    const bindings = authzData();
    const key = `oauth-flow:${flowId}`;
    if (bindings[key]) { bindings[key] = { ...bindings[key], blocked: true }; saveAuthz(bindings); }
  }

  function guardOAuthStart(req, res, next) {
    const installationId = String(req.body?.beatgalerUserId || "").trim();
    const current = linkedAccount(installationId);
    let expectedOwnerId = null;
    let existingProviderLogin = false;
    const token = bearerToken(req);
    if (token) {
      const auth = authenticate(req, res);
      if (!auth) return;
      expectedOwnerId = String(auth.user.id);
      if (current && String(current.beatgalerAccountId || "") !== expectedOwnerId) return sendJson(res, 403, "This installation belongs to another BeatGaler account.");
    } else if (current) {
      // A returning user's previous session may have expired. Let the same
      // provider prove account ownership again, never a different provider.
      const provider = String(req.body?.provider || "").trim().toLowerCase();
      const owner = userById(String(current.beatgalerAccountId || ""));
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
          if (state) rememberOAuthGuard(state, payload.flow_id, installationId, expectedOwnerId, existingProviderLogin);
        } catch {}
      }
      return originalJson(payload);
    };
    next();
  }

  async function guardOAuthCallback(req, res, next) {
    const state = String(req.query?.state || "").trim();
    const bindings = authzData();
    const key = `oauth:${state}`;
    const guard = bindings[key];
    if (!guard || Number(guard.expiresAt || 0) <= now()) return res.status(400).send("BeatGaler sign-in request expired. Return to BeatGaler and try again.");
    delete bindings[key]; saveAuthz(bindings);
    const current = linkedAccount(guard.installationId);
    if (guard.expectedOwnerId) {
      if (current && String(current.beatgalerAccountId || "") !== String(guard.expectedOwnerId)) {
        markOAuthFlowBlocked(guard.flowId);
        return res.status(403).send("This BeatGaler installation changed ownership during sign-in. Start again.");
      }
    } else if (current) {
      markOAuthFlowBlocked(guard.flowId);
      return res.status(403).send("This BeatGaler installation was claimed during sign-in. Start again.");
    }
    // Secure re-login: OAuth provider identity MUST map to the same owner.
    // The actual identity is not known until the provider callback completes.
    if (guard.expectedOwnerId && guard.existingProviderLogin) {
      req.beatgalerOAuthExpectedOwnerId = String(guard.expectedOwnerId);
    }
    if (!current && !(await reserveInstallationClaim(res, guard.installationId, guard.expectedOwnerId || `oauth:${guard.flowId}`))) {
      markOAuthFlowBlocked(guard.flowId);
      return;
    }
    next();
  }

  function guardOAuthPoll(req, res, next) {
    const flowId = String(req.body?.flowId || "").trim();
    const key = `oauth-flow:${flowId}`;
    const bindings = authzData();
    const guard = bindings[key];
    if (!guard || Number(guard.expiresAt || 0) <= now()) return sendJson(res, 400, "OAuth sign-in request expired. Start again.");
    if (guard.blocked) {
      delete bindings[key]; saveAuthz(bindings);
      return sendJson(res, 403, "This BeatGaler installation changed ownership during sign-in. Start again.");
    }
    req.body = req.body || {};
    req.body.beatgalerUserId = String(guard.installationId);
    let completed = false;
    const originalJson = res.json.bind(res);
    res.json = payload => {
      completed = !payload?.pending;
      return originalJson(payload);
    };
    // A 503 (session authority or durability barrier) did not deliver the result, so the client can poll again.
    res.once("finish", () => {
      if (!completed || Number(res.statusCode || 200) >= 500) return;
      // The response has already left. The guard expires on its own if this cleanup fails.
      try { const latest = authzData(); delete latest[key]; saveAuthz(latest); } catch {}
    });
    next();
  }

  function logoutSession(req, res, next) {
    const auth = authenticate(req, res);
    if (!auth) return;
    const binding = authzData()?.[auth.key] || null;
    req.body = req.body || {};
    if (binding?.installationId && String(binding.tenantId || auth.user.id) === String(auth.user.id)) req.body.beatgalerUserId = String(binding.installationId);
    else {
      const requestedInstallation = String(req.body.beatgalerUserId || req.headers?.["x-beatgaler-installation-id"] || "").trim();
      if (requestedInstallation && String(linkedAccount(requestedInstallation)?.beatgalerAccountId || "") === String(auth.user.id)) req.body.beatgalerUserId = requestedInstallation;
      else delete req.body.beatgalerUserId;
    }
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

  function bindSessionOnSuccess(req, res, next) {
    const requestedInstallation = String(req.body?.beatgalerUserId || req.headers?.["x-beatgaler-installation-id"] || "").trim();
    if (!requestedInstallation) return next();
    const originalJson = res.json.bind(res);
    res.json = payload => {
      const status = Number(res.statusCode || 200);
      if (status >= 200 && status < 300 && payload?.user?.id) {
        bindSessionInstallation(confirmedSession(req, payload), requestedInstallation);
      }
      return originalJson(payload);
    };
    next();
  }

  function legacyLibraryUpsert(_req, res) {
    return sendJson(res, 410, "Legacy server-side library index upload is disabled. Use the active Galer Cloud session.");
  }

  return {
    preUpload, postUpload, bodyOwner, installationOwner, beatTopicOwner, registrationGate,
    guardRegisterInstallation, guardLoginInstallation, guardSessionRebind, guardOAuthStart, guardOAuthCallback, guardOAuthPoll, logoutSession,
    bindSessionOnSuccess, legacyLibraryUpsert, authenticate,
    authorizeInstallation: authorizeSessionInstallation, authorizeSessionInstallation, bindSessionInstallation,
    constants: { FILE_UPLOAD_LIMIT_BYTES, uploadWindowMs, uploadRequestsPerWindow, uploadConcurrency },
  };
}

function installHttpContainment(ctx, options = {}) {
  if (!ctx?.entries || ctx.entries.httpContainment) return;
  assertIdentityReaderInjected("http-containment", options);
  ctx.entries.httpContainment = {};
  ctx.entries.httpContainment.containment = createHttpContainment(options);
}

function wrapHttpContainmentPost(routePath, handlers) {
  const { next, ctx } = this;
  const containment = ctx?.entries.httpContainment?.containment;
  if (!containment) return next(routePath, ...handlers);
  if (routePath === "/library/upsert") return next(routePath, containment.legacyLibraryUpsert);
  if (routePath === "/auth/register") return next(routePath, containment.registrationGate, containment.guardRegisterInstallation, containment.bindSessionOnSuccess, ...handlers);
  if (routePath === "/auth/login") return next(routePath, containment.guardLoginInstallation, containment.bindSessionOnSuccess, ...handlers);
  if (routePath === "/auth/session") return next(routePath, containment.guardSessionRebind, containment.bindSessionOnSuccess, ...handlers);
  if (routePath === "/auth/oauth/start") return next(routePath, containment.guardOAuthStart, ...handlers);
  if (routePath === "/auth/oauth/poll") return next(routePath, containment.guardOAuthPoll, containment.bindSessionOnSuccess, ...handlers);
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
  if (routePath === "/auth/oauth/:provider/callback") return next(routePath, containment.guardOAuthCallback, ...handlers);
  if (INSTALLATION_GET_ROUTES.has(routePath)) return next(routePath, containment.installationOwner, ...handlers);
  return next(routePath, ...handlers);
}

module.exports = { FILE_UPLOAD_LIMIT_BYTES, createHttpContainment, installHttpContainment, wrapHttpContainmentPost, wrapHttpContainmentGet };
