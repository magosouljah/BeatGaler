import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";

const require = createRequire(import.meta.url);
const { createGuardContext, mountAccountRouteGuards } = require("../cloud-server/account-route-guards.js");
const { FILE_UPLOAD_LIMIT_BYTES, createHttpContainment, installHttpContainment } = require("../cloud-server/http-containment.js");
const { createJsonSessionPort } = require("../cloud-server/identity-sessions-json.js");
const { createSessionAuthority } = require("../cloud-server/session-authority.js");
const { resolveRequest, seedJsonInstallation } = require("../cloud-server/tests/helpers/session-fixtures.cjs");
function sessionKey(token) { return crypto.createHash("sha256").update(token).digest("hex"); }
function responseRecorder() {
  const res = new EventEmitter(); res.statusCode = 200; res.payload = null;
  res.status = code => { res.statusCode = code; return res; };
  res.json = payload => { res.payload = payload; return res; };
  res.send = payload => { res.payload = payload; return res; };
  return res;
}
function rawRequest({ token = "", headers = {}, body = {}, query = {}, ip = "127.0.0.1", file } = {}) {
  const req = { headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body, ip, socket: { remoteAddress: ip }, file };
  // Express 5 exposes req.query as a getter with no setter. Model that contract
  // so containment regressions fail if middleware ever assigns req.query again.
  Object.defineProperty(req, "query", { configurable: true, enumerable: true, get: () => query });
  return req;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beatgaler-containment-"));
// Containment reads the session that the real request resolver (session-security) shares on `req`.
const request = options => resolveRequest(rawRequest(options), { dataDir: dir });
const token = "test-session-token";
const unboundToken = "legacy-unbound-token";
const userId = "usr_test";
const installationId = "install_test";
fs.writeFileSync(path.join(dir, "accounts-data.json"), JSON.stringify({
  users: [
    { id: userId, username: "tester#0001", email: "tester@example.test" },
    { id: "usr_other", username: "other#0001", email: "other@example.test" },
  ],
  sessions: {
    [sessionKey(token)]: { userId, installationId, tenantId: userId, createdAt: Date.now(), expiresAt: Date.now() + 60_000 },
    [sessionKey(unboundToken)]: { userId, createdAt: Date.now(), expiresAt: Date.now() + 60_000 },
  },
}, null, 2));
fs.writeFileSync(path.join(dir, "cloud-data.json"), JSON.stringify({ linkedAccounts: {
  [installationId]: { beatgalerAccountId: userId }, other_install: { beatgalerAccountId: "usr_other" },
}, beatTopics: { [`${installationId}:beat_a`]: { messageThreadId: 101 } } }, null, 2));

try {
  const sessions = createSessionAuthority(createJsonSessionPort({ dataDir: dir }));
  const containment = createHttpContainment({ dataDir: dir, sessions, env: { NODE_ENV: "production", BEATGALER_UPLOAD_RATE_MAX: "20", BEATGALER_UPLOAD_CONCURRENCY: "2" } });

  {
    const req = await request(); const res = responseRecorder(); let nextCalled = false;
    containment.preUpload(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 401); assert.equal(nextCalled, false);
  }
  {
    const res = responseRecorder();
    containment.preUpload(rawRequest({ token }), res, () => assert.fail("an unresolved Bearer proves nothing"));
    assert.equal(res.statusCode, 401);
  }
  {
    const req = await request({ token: unboundToken, headers: { "x-beatgaler-installation-id": installationId }, body: { beatgalerUserId: installationId } });
    const res = responseRecorder(); let nextCalled = false;
    containment.installationOwner(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 403); assert.equal(nextCalled, false, "client ids cannot authorize an unbound session");
  }
  {
    const req = await request({ token, headers: { "x-beatgaler-installation-id": "other_install" }, body: { beatgalerUserId: "other_install" }, query: { beatgalerUserId: "other_install" } });
    const res = responseRecorder(); let nextCalled = false;
    containment.installationOwner(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.body.beatgalerUserId, installationId);
    assert.equal(req.query.beatgalerUserId, "other_install", "Express query hints remain read-only and are not trusted as canonical authority");
    assert.equal(req.beatgalerAuthorizedInstallationId, installationId);
    assert.equal(req.beatgalerAuthorizedTenantId, userId);
  }
  {
    const req = await request({ body: { beatgalerUserId: "other_install", email: "tester@example.test" } });
    const res = responseRecorder(); let nextCalled = false;
    await containment.guardLoginInstallation(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 403); assert.equal(nextCalled, false, "login must not rebind another account's installation");
  }
  {
    const req = await request({ body: { beatgalerUserId: "other_install", identifier: "other@example.test" } });
    const res = responseRecorder(); let nextCalled = false;
    await containment.guardLoginInstallation(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true, "same-account login may resume its own installation");
  }
  {
    // Two sign-ins may pass the early check at the same time, but only one of them can link the installation. The other
    // gets neither a link nor a session.
    const fresh = "install_claim_race";
    for (const identifier of ["tester@example.test", "other@example.test"]) {
      const res = responseRecorder(); let nextCalled = false;
      await containment.guardLoginInstallation(await request({ body: { beatgalerUserId: fresh, identifier } }), res, () => { nextCalled = true; });
      assert.equal(nextCalled, true, "the early check reserves nothing");
    }
    const accounts = JSON.parse(fs.readFileSync(path.join(dir, "accounts-data.json"), "utf8"));
    for (const user of accounts.users) user.storageChatId = "-1001234567890";
    fs.writeFileSync(path.join(dir, "accounts-data.json"), JSON.stringify(accounts));
    const results = await Promise.allSettled([userId, "usr_other"].map(id => sessions.issue({ userId: id, installation: { installationId: fresh } })));
    assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(results.find(result => result.reason).reason.code, "INSTALLATION_CONFLICT");
    const links = JSON.parse(fs.readFileSync(path.join(dir, "cloud-data.json"), "utf8")).linkedAccounts;
    assert.equal(links[fresh].beatgalerAccountId, results[0].value ? userId : "usr_other");
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, "authz-session-bindings.json"), "utf8"))).length, 1);

    // An account that may be new reserves it first. The reservation excludes every other flow until its owner releases it.
    const reserved = "install_reserved";
    const signup = { installationId: reserved, token: "signup:1" };
    assert.equal(await sessions.installations.reserve(signup), "reserved");
    await assert.rejects(sessions.issue({ userId, installation: { installationId: reserved } }), { code: "INSTALLATION_CLAIM_BUSY" });
    assert.equal(await sessions.installations.reserve({ ...signup, token: "oauth:2" }), "busy");
    assert.equal(await sessions.installations.release({ ...signup, token: "oauth:2" }), false);
    assert.equal(await sessions.installations.release(signup), true);
    assert.equal(await sessions.installations.reserve({ ...signup, token: "oauth:2" }), "reserved", "available after its owner releases it");
    await sessions.installations.release({ ...signup, token: "oauth:2" });
  }
  {
    const req = await request({ token, body: { beatgalerUserId: "other_install" } });
    const res = responseRecorder(); let nextCalled = false;
    await containment.guardSessionRebind(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 403); assert.equal(nextCalled, false, "validated session cannot claim foreign installation");
  }
  {
    const req = await request({ body: { beatgalerUserId: "other_install", provider: "google" } });
    const res = responseRecorder(); let nextCalled = false;
    await containment.guardOAuthStart(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 403); assert.equal(nextCalled, false, "unauthenticated OAuth cannot target an already-linked installation");
  }
  {
    const fresh = "install_oauth_fresh";
    const req = await request({ body: { beatgalerUserId: fresh, provider: "google" } });
    const res = responseRecorder();
    await containment.guardOAuthStart(req, res, () => {
      res.json({ ok: true, flow_id: "flow_fresh", authorization_url: "https://accounts.example/authorize?state=state_fresh" });
    });
    let bindings = JSON.parse(fs.readFileSync(path.join(dir, "authz-session-bindings.json"), "utf8"));
    assert.equal(bindings["oauth:state_fresh"].installationId, fresh);
    assert.equal(bindings["oauth-flow:flow_fresh"].installationId, fresh);

    const cloud = JSON.parse(fs.readFileSync(path.join(dir, "cloud-data.json"), "utf8"));
    cloud.linkedAccounts[fresh] = { beatgalerAccountId: "usr_other" };
    fs.writeFileSync(path.join(dir, "cloud-data.json"), JSON.stringify(cloud, null, 2));
    const cbReq = await request({ query: { state: "state_fresh" } });
    const cbRes = responseRecorder(); let callbackNext = false;
    await containment.guardOAuthCallback(() => { callbackNext = true; })(cbReq, cbRes);
    assert.equal(cbRes.statusCode, 403); assert.equal(callbackNext, false, "OAuth race cannot overwrite an installation claimed after flow start");

    const pollReq = await request({ body: { flowId: "flow_fresh", beatgalerUserId: "other_install" } });
    const pollRes = responseRecorder(); let pollNext = false;
    containment.guardOAuthPoll(pollReq, pollRes, () => { pollNext = true; });
    assert.equal(pollRes.statusCode, 403); assert.equal(pollNext, false, "blocked OAuth flow cannot rebind through poll");

    delete cloud.linkedAccounts[fresh];
    fs.writeFileSync(path.join(dir, "cloud-data.json"), JSON.stringify(cloud, null, 2));
  }
  {
    const fresh = "install_oauth_poll";
    const req = await request({ body: { beatgalerUserId: fresh, provider: "google" } });
    const res = responseRecorder();
    await containment.guardOAuthStart(req, res, () => {
      res.json({ ok: true, flow_id: "flow_poll", authorization_url: "https://accounts.example/authorize?state=state_poll" });
    });
    const pollReq = await request({ body: { flowId: "flow_poll", beatgalerUserId: "other_install" } });
    const pollRes = responseRecorder(); let pollNext = false;
    containment.guardOAuthPoll(pollReq, pollRes, () => { pollNext = true; pollRes.json({ ok: true, pending: true }); });
    assert.equal(pollNext, true);
    assert.equal(pollReq.body.beatgalerUserId, fresh, "OAuth poll installation must come from server-side flow reservation");

    // A 503 did not deliver the result, so the reservation stays. A final response consumes it.
    for (const [status, reserved] of [[503, true], [200, false]]) {
      const finalRes = responseRecorder();
      containment.guardOAuthPoll(await request({ body: { flowId: "flow_poll" } }), finalRes, () => finalRes.status(status).json({}));
      finalRes.emit("finish");
      const saved = JSON.parse(fs.readFileSync(path.join(dir, "authz-session-bindings.json"), "utf8"));
      assert.equal("oauth-flow:flow_poll" in saved, reserved, `reservation after ${status}`);
    }
  }
  {
    const req = await request({ token: unboundToken, body: { beatgalerUserId: "other_install" } });
    const res = responseRecorder(); let nextCalled = false;
    await containment.logoutSession(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal("beatgalerUserId" in req.body, false, "unbound logout cannot release another user's installation");
  }
  {
    const req = await request({ token: unboundToken, body: { beatgalerUserId: installationId } });
    const res = responseRecorder(); let nextCalled = false;
    await containment.logoutSession(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.body.beatgalerUserId, installationId, "signup-style unbound logout can release its own installation");
  }
  {
    const req = await request({ token: unboundToken, headers: { "x-beatgaler-installation-id": installationId } });
    const res = responseRecorder(); let nextCalled = false;
    await containment.logoutSession(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.body.beatgalerUserId, installationId, "unbound logout accepts an owned installation from the header");
  }
  {
    const req = await request({ token: unboundToken, headers: { "x-beatgaler-installation-id": "other_install" } });
    const res = responseRecorder(); let nextCalled = false;
    await containment.logoutSession(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal("beatgalerUserId" in req.body, false, "unbound logout cannot release another user's installation from the header");
  }
  {
    const installation = { installationId };
    await sessions.installations.link({ userId, sessionHash: sessionKey(token), installation });
    await assert.rejects(sessions.installations.link({ userId: "usr_other", sessionHash: sessionKey(token), installation }),
      { code: "SESSION_INVALID" }, "another owner's session cannot bind this installation");
    const req = await request({ token, body: { beatgalerUserId: "other_install" } });
    const res = responseRecorder(); let nextCalled = false;
    await containment.logoutSession(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.body.beatgalerUserId, installationId, "server-side binding takes priority over a foreign body installation");
  }
  {
    const req = await request({ token, headers: { "content-length": String(FILE_UPLOAD_LIMIT_BYTES + 1) } });
    const res = responseRecorder(); let nextCalled = false;
    containment.preUpload(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 413); assert.equal(nextCalled, false, "limit +1 metadata must be rejected before Multer");
  }
  {
    const req = await request({ token, headers: { "content-length": String(FILE_UPLOAD_LIMIT_BYTES + 1024 * 1024 + 1) } });
    const res = responseRecorder(); let nextCalled = false;
    containment.preUpload(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 413); assert.equal(nextCalled, false);
  }
  {
    const req = await request({ token, body: { beatgalerUserId: "other_install" }, file: { size: FILE_UPLOAD_LIMIT_BYTES } });
    const res = responseRecorder(); let preNext = false;
    containment.preUpload(req, res, () => { preNext = true; }); assert.equal(preNext, true);
    let postNext = false; containment.postUpload(req, res, () => { postNext = true; });
    assert.equal(postNext, true); assert.equal(req.body.beatgalerUserId, installationId); res.emit("finish");
  }
  {
    const req = await request({ token, file: { size: FILE_UPLOAD_LIMIT_BYTES + 1 } });
    const res = responseRecorder(); containment.preUpload(req, res, () => {});
    let nextCalled = false; containment.postUpload(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 413); assert.equal(nextCalled, false); res.emit("finish");
  }
  {
    const bound = createHttpContainment({ dataDir: dir, env: { NODE_ENV: "development" } });
    seedJsonInstallation(dir, { sessionHash: sessionKey(unboundToken), userId, installationId });
    const req = await request({ token: unboundToken, body: { beatgalerUserId: "other_install" } }); const res = responseRecorder(); let nextCalled = false;
    bound.installationOwner(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true); assert.equal(req.body.beatgalerUserId, installationId);
  }
  {
    const req = await request({ token, body: { beatId: "beat_a", telegramTopicId: 202, beatgalerUserId: "other_install" } });
    const res = responseRecorder(); let nextCalled = false;
    containment.beatTopicOwner(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 403); assert.equal(nextCalled, false, "foreign object topic id must not mutate another object");
  }
  {
    const req = await request({ token, body: { beatId: "beat_a", telegramTopicId: 101 } });
    const res = responseRecorder(); let nextCalled = false;
    containment.beatTopicOwner(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true, "owned topic id remains valid");
  }
  {
    const fakeExpress = { application: {} }; const registered = [];
    fakeExpress.application.post = function(route, ...handlers) { registered.push({ method: "post", route, handlers }); return this; };
    fakeExpress.application.get = function(route, ...handlers) { registered.push({ method: "get", route, handlers }); return this; };
    const guardContext = createGuardContext();
    installHttpContainment(guardContext, { dataDir: dir, env: { NODE_ENV: "production" } });
    const app = Object.create(fakeExpress.application);
    mountAccountRouteGuards(app, undefined, guardContext);
    const multer = () => {};
    app.post("/beats/upload", multer, () => {});
    const uploadRoute = registered.find(x => x.route === "/beats/upload");
    assert.equal(uploadRoute.handlers.length, 4);
    assert.notEqual(uploadRoute.handlers[0], multer, "authorization/rate boundary must run before Multer");
    assert.equal(uploadRoute.handlers[1], multer);
    app.post("/beats/delete-topics-batch", () => {});
    const batchDelete = registered.find(x => x.route === "/beats/delete-topics-batch");
    assert.equal(batchDelete.handlers.length, 2, "batch topic delete must be installation-authorized before mutation");
    app.get("/telegram/connect/status", () => {});
    const statusRoute = registered.find(x => x.route === "/telegram/connect/status");
    assert.equal(statusRoute.handlers.length, 2, "installation authorization must precede GET handler");
    app.get("/auth/oauth/:provider/callback", () => assert.fail("provider callback work must not start"));
    const oauthCallback = registered.find(x => x.route === "/auth/oauth/:provider/callback");
    const denied = responseRecorder();
    await oauthCallback.handlers[0]({ query: { state: "unknown" } }, denied, () => assert.fail("an unknown flow must stop here"));
    assert.equal(denied.statusCode, 400, "OAuth ownership guard must precede provider callback work");
  }

  console.log("PASS regression-http-containment D6 authz");
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
