"use strict";

const { requiredEnv } = require('./runtime-env');
const { requestSession } = require("./session-authority");
const fs = require("fs");
const path = require("path");

const FILE_UPLOAD_LIMIT_BYTES = 1_990_000_000;
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;
const DEFAULT_UPLOAD_WINDOW_MS = 60_000;
const DEFAULT_UPLOAD_REQUESTS_PER_WINDOW = 30;
const DEFAULT_UPLOAD_CONCURRENCY = 2;

const UPLOAD_ROUTES = new Set(["/metadata/artwork", "/beats/upload", "/projects/upload", "/cloud-files/upload"]);
const BODY_OWNER_ROUTES = new Set(["/metadata/upsert", "/library/artwork"]);
// Sign-in, session, logout, disconnect and OAuth routes own their installation checks (A/B routers on P9-B).
const INSTALLATION_POST_ROUTES = new Set([
  "/events/ticket", "/telegram/connect/start",
  "/beats/delete-topic", "/beats/delete-topics-batch",
]);
const INSTALLATION_GET_ROUTES = new Set(["/telegram/connect/status"]);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return fallback; }
}

function requestIp(req) {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function sendJson(res, status, error, extra = {}) {
  return res.status(status).json({ error, ...extra });
}

// X80-C U2: Direct containment only. The session resolved by P9-B (`resolve` excludes tombstones and provisionals) and
// its installation link decide; there is no accounts file, no session bindings file and no JSON fallback.
function createHttpContainment(options = {}) {
  const dataDir = options.dataDir || require("./state-dir").STATE_DIR;
  const env = options.env || requiredEnv();
  const now = options.now || (() => Date.now());
  // Beat topics are catalog data, not accounts: read only to check a hinted topic before a delete.
  const cloudFile = path.join(dataDir, "cloud-data.json");
  const uploadWindowMs = Math.max(1_000, Number(env.BEATGALER_UPLOAD_RATE_WINDOW_MS || DEFAULT_UPLOAD_WINDOW_MS));
  const uploadRequestsPerWindow = Math.max(1, Number(env.BEATGALER_UPLOAD_RATE_MAX || DEFAULT_UPLOAD_REQUESTS_PER_WINDOW));
  const uploadConcurrency = Math.max(1, Number(env.BEATGALER_UPLOAD_CONCURRENCY || DEFAULT_UPLOAD_CONCURRENCY));
  const rateBuckets = new Map();
  const activeUploads = new Map();

  function cloudData() { return readJson(cloudFile, { beatTopics: {} }); }

  function authenticate(req, res) {
    const session = requestSession(req);
    if (!session) { sendJson(res, 401, "Session expired. Sign in again."); return null; }
    return { key: session.innerHash, session: session.record, user: { id: String(session.userId) } };
  }

  function authorizeSessionInstallation(req, res, { upload = false } = {}) {
    const auth = req.beatgalerPreAuth || authenticate(req, res);
    if (!auth) { if (upload) cleanupUploadedFile(req); return null; }
    const { installation_id: installationId, installation_linked_at: linkedAt } = auth.session;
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

  function legacyLibraryUpsert(_req, res) {
    return sendJson(res, 410, "Legacy server-side library index upload is disabled. Use the active Galer Cloud session.");
  }

  return {
    preUpload, postUpload, bodyOwner, installationOwner, beatTopicOwner, legacyLibraryUpsert, authenticate,
    authorizeInstallation: authorizeSessionInstallation, authorizeSessionInstallation,
    constants: { FILE_UPLOAD_LIMIT_BYTES, uploadWindowMs, uploadRequestsPerWindow, uploadConcurrency },
  };
}

function installHttpContainment(ctx, options = {}) {
  if (!ctx?.entries || ctx.entries.httpContainment) return;
  ctx.entries.httpContainment = {};
  ctx.entries.httpContainment.containment = createHttpContainment(options);
}

function wrapHttpContainmentPost(routePath, handlers) {
  const { next, ctx } = this;
  const containment = ctx?.entries.httpContainment?.containment;
  if (!containment) return next(routePath, ...handlers);
  if (routePath === "/library/upsert") return next(routePath, containment.legacyLibraryUpsert);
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
  if (INSTALLATION_GET_ROUTES.has(routePath)) return next(routePath, containment.installationOwner, ...handlers);
  return next(routePath, ...handlers);
}

module.exports = { FILE_UPLOAD_LIMIT_BYTES, createHttpContainment, installHttpContainment, wrapHttpContainmentPost, wrapHttpContainmentGet };
