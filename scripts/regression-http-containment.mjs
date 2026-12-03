import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";

const require = createRequire(import.meta.url);
const { createGuardContext, mountAccountRouteGuards } = require("../cloud-server/account-route-guards.js");
const { FILE_UPLOAD_LIMIT_BYTES, createHttpContainment, installHttpContainment } = require("../cloud-server/http-containment.js");
const { createMemoryFixture } = require("../cloud-server/tests/helpers/identity-memory.cjs");
const { createSessionAuthority } = require("../cloud-server/session-authority.js");
const { resolveRequest } = require("../cloud-server/tests/helpers/session-fixtures.cjs");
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
try {
  const fixture = createMemoryFixture();
  const userId = fixture.seed.user({ username: "tester", email: "tester@example.test" });
  const installationId = "install_test";
  const proof = { kind: "password", userId, generation: "1" };
  const token = await fixture.port.sessions.issue({ userId, proof, installationId });
  const unboundToken = await fixture.port.sessions.issue({ userId, proof });
  const sessions = createSessionAuthority(fixture.port.sessions);
  const request = options => resolveRequest(rawRequest(options), { sessions });
  fs.writeFileSync(path.join(dir, "cloud-data.json"), JSON.stringify({
    beatTopics: { [`${installationId}:beat_a`]: { messageThreadId: 101 } },
  }));
  const containment = createHttpContainment({ dataDir: dir,
    env: { NODE_ENV: "production", BEATGALER_UPLOAD_RATE_MAX: "20", BEATGALER_UPLOAD_CONCURRENCY: "2" } });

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
  }

  console.log("PASS regression-http-containment D6 authz");
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
