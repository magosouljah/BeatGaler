"use strict";

const { requiredEnv } = require('./runtime-env');
const crypto = require("crypto");

const AUTH_ROUTES = new Set([
  "/auth/login",
  "/auth/register",
  "/auth/signup/verify",
  "/auth/signup/resend",
  "/auth/password/change",
]);

// Anything but text counts as missing: turning it into text could throw, and skip the limits.
function normalized(value) {
  return (typeof value === "string" ? value : "").trim().toLowerCase().slice(0, 320);
}

// Marks a field that was sent but is not text.
const INVALID = Symbol("invalid");

function requestIp(req) {
  // Use Express' resolved IP identity (or the socket fallback). Do not trust a
  // client-controlled X-Forwarded-For header unless Express itself is later
  // configured with an explicit trusted-proxy policy.
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function opaque(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function createAuthAbuseControls(options = {}) {
  const env = options.env || requiredEnv();
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const windowMs = Math.max(1_000, Number(env.BEATGALER_AUTH_RATE_WINDOW_MS || 60_000));
  const ipMax = Math.max(1, Number(env.BEATGALER_AUTH_RATE_IP_MAX || 30));
  const accountMax = Math.max(1, Number(env.BEATGALER_AUTH_RATE_ACCOUNT_MAX || 12));
  const tenantMax = Math.max(1, Number(env.BEATGALER_AUTH_RATE_TENANT_MAX || 60));
  const baseDelayMs = Math.max(0, Number(env.BEATGALER_AUTH_FAILURE_DELAY_MS || 125));
  const maxDelayMs = Math.max(baseDelayMs, Number(env.BEATGALER_AUTH_FAILURE_DELAY_MAX_MS || 2_000));
  const buckets = new Map();
  const failures = new Map();

  function consume(key, limit) {
    if (!key) return { allowed: true, remaining: limit };
    const stamp = now();
    let bucket = buckets.get(key);
    if (!bucket || stamp - bucket.startedAt >= windowMs) {
      // Oldest first, so the expired ones do not pile up.
      for (const [oldKey, old] of buckets) {
        if (stamp - old.startedAt < windowMs) break;
        buckets.delete(oldKey);
      }
      bucket = { startedAt: stamp, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    return { allowed: bucket.count <= limit, remaining: Math.max(0, limit - bucket.count) };
  }

  function dimensions(req) {
    const body = req.body || {};
    // The first field that is text. If none is but one was sent, it shares one key: its attempts still count (X139).
    const first = values => values.map(normalized).find(Boolean) || (values.some(value => value != null && value !== "" && typeof value !== "string") ? INVALID : "");
    const account = first([body.identifier, body.email, body.username, body.beatgalerUserId]);
    const tenant = first([body.tenantId, body.tenant_id, body.beatgalerUserId, req.headers?.["x-beatgaler-installation-id"]]);
    // Anyone can sign up with someone else's email, so it must not be limited by email alone (N4).
    const from = /^\/auth\/register\/?$/i.test(String(req.path || "")) ? `|ip:${requestIp(req)}` : "";
    return {
      ip: `ip:${opaque(requestIp(req))}`,
      account: account === INVALID ? "account:invalid" : account ? `account:${opaque(account + from)}` : "",
      tenant: tenant === INVALID ? "tenant:invalid" : tenant ? `tenant:${opaque(tenant)}` : "",
    };
  }

  function failureKey(req) {
    const dims = dimensions(req);
    return dims.account || dims.ip;
  }

  function tooMany(res) {
    res.setHeader?.("Retry-After", String(Math.max(1, Math.ceil(windowMs / 1000))));
    return res.status(429).json({ error: "Too many authentication attempts. Please retry later." });
  }

  // A body that cannot be read is answered before the limits of its route, so it counts here. Returns whether it answered.
  function rejectInvalidBody(req, res) {
    if (!/^\/auth\//i.test(String(req.originalUrl || "")) || consume(dimensions({ ip: req.ip, socket: req.socket }).ip, ipMax).allowed) return false;
    tooMany(res);
    return true;
  }

  async function middleware(req, res, next) {
    const dims = dimensions(req);
    // In order: a request rejected by address must not use up the other limits or their memory.
    if (![[dims.ip, ipMax], [dims.account, accountMax], [dims.tenant, tenantMax]].every(([key, limit]) => consume(key, limit).allowed)) {
      return tooMany(res);
    }

    const key = failureKey(req);
    const streak = Number(failures.get(key) || 0);
    if (streak > 0 && baseDelayMs > 0) {
      const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(streak - 1, 8)));
      await sleep(delay);
    }

    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      const code = Number(res.statusCode || 0);
      if (code === 401 || code === 403) failures.set(key, Math.min(16, streak + 1));
      else if (code >= 200 && code < 400) failures.delete(key);
    };
    res.once?.("finish", record);
    res.once?.("close", record);
    next();
  }

  return {
    middleware,
    rejectInvalidBody,
    dimensions,
    constants: { windowMs, ipMax, accountMax, tenantMax, baseDelayMs, maxDelayMs },
  };
}

// Counters live per instance (ctx.entries.authAbuse.controls). The only process-level record is
// which Express modules already carry the express.json patch: the patch mutates that shared module
// object and is ctx-independent, so it must be applied once per module, not once per ctx (B8).
const jsonPatchedModules = new WeakSet();

function installAuthAbuseControls(ctx, { express, ...options } = {}) {
  if (!ctx || typeof ctx.entries !== "object" || ctx.entries === null) {
    throw new TypeError("installAuthAbuseControls: a guard context with entries is required.");
  }
  if (!express || (typeof express !== "object" && typeof express !== "function") || typeof express.json !== "function") {
    throw new TypeError("installAuthAbuseControls: options.express with a json() factory is required.");
  }
  if (ctx.entries.authAbuse) return;
  const controls = createAuthAbuseControls(options);
  ctx.entries.authAbuse = { controls };
  if (jsonPatchedModules.has(express)) return;
  jsonPatchedModules.add(express);
  const originalJson = express.json;
  const limit = (req, res, next) => controls.middleware(req, res, next);
  limit.beatgalerAuthLimit = true; // So the route's owner can run it first (pending-signup-boundary.js).

  express.json = function patchedJson(...args) {
    const parser = originalJson.apply(this, args);
    return function guardedJson(req, res, next) {
      parser(req, res, error => {
        if (!error) return next();
        // X139: this callback runs outside Express. If the answer itself fails, hand that failure over as an internal error,
        // without the original's type or status.
        try {
          if (controls.rejectInvalidBody(req, res)) return undefined;
          const status = Number(error.status || error.statusCode || 400);
          if (status === 413 || error.type === "entity.too.large") {
            return res.status(413).json({ error: "Request body is too large." });
          }
          return res.status(400).json({ error: "Malformed JSON body." });
        } catch (cause) {
          return next(new Error("The rejected body could not be answered.", { cause }));
        }
      });
    };
  };
}

function wrapAuthAbusePost(routePath, handlers) {
  const { next, ctx } = this;
  const controls = ctx?.entries.authAbuse?.controls;
  if (controls && AUTH_ROUTES.has(routePath)) {
    return next(routePath, controls.middleware, ...handlers);
  }
  return next(routePath, ...handlers);
}

module.exports = {
  AUTH_ROUTES,
  createAuthAbuseControls,
  installAuthAbuseControls,
  wrapAuthAbusePost,
};
