"use strict";

const crypto = require("crypto");
const { requestSession, sendAuthorityFailure, sendSessionUnavailable } = require("./session-authority");

const EVENT_TICKET_TTL_MS = 60 * 1000;
const EVENT_SESSION_CHECK_MS = 60 * 1000;
// Enough for two changes of the account in a row, such as signing in and linking its installation. If they continue, the
// 503 does not decide: the client asks for another ticket.
const REDEEM_READS = 3;
const SESSION_INVALID = "SESSION_INVALID";
const NOT_AUTHORIZED = "INSTALLATION_NOT_AUTHORIZED";

// Event-driven desktop updates. BeatGaler holds one lightweight SSE connection;
// it does NOT poll the whole Telegram library on a timer.
function createEventStreams({ sessions, authenticatedInstallation, safeRequestId }) {
  const clientsByInstallation = new Map();
  const tickets = new Map();

  function addClient(beatgalerUserId, sourceId, res) {
    if (!clientsByInstallation.has(beatgalerUserId)) clientsByInstallation.set(beatgalerUserId, new Set());
    const client = { sourceId: sourceId || "", res };
    clientsByInstallation.get(beatgalerUserId).add(client);
    return client;
  }

  function removeClient(beatgalerUserId, client) {
    const clients = clientsByInstallation.get(beatgalerUserId);
    if (!clients) return;
    clients.delete(client);
    if (clients.size === 0) clientsByInstallation.delete(beatgalerUserId);
  }

  function consumeTicket(ticket, installationId) {
    const key = String(ticket || "");
    const entry = tickets.get(key);
    tickets.delete(key);
    if (!entry || entry.expiresAt <= Date.now() || entry.installationId !== String(installationId)) return null;
    return entry;
  }

  // Why this ticket no longer authorizes its installation, or null. The session must be live, still use that installation,
  // and belong to its owner.
  async function refusalOf({ sessionHash, userId, installationId }) {
    const session = await sessions.resolve(sessionHash);
    if (String(session?.user_id || "") !== userId) return SESSION_INVALID;
    return session.installation_id === installationId && session.installation_linked_at ? null : NOT_AUTHORIZED;
  }

  // Once open, only a write that can take this ticket's authorization away is checked: a new login of the same user, or a
  // link of another session or to the ticket's own installation, cannot. A change without a description (revocations,
  // account writes, an unknown outcome) is always checked. Until the stream opens every change of the user counts.
  function mayRevoke(change, ticket) {
    if (!change) return true;
    if (change.operation === 'issue') return false;
    if (change.operation === 'link') {
      return change.sessionHash === ticket.sessionHash && change.installationId !== ticket.installationId;
    }
    return true;
  }

  // After the stream opens, calls `end` if this ticket is no longer authorized or the authority cannot confirm it. It asks
  // every minute, and a check still pending after a minute also ends the stream. Returns `check` and `stop`.
  function watchStream(ticket, end) {
    const check = () => refusalOf(ticket).catch(() => SESSION_INVALID).then(reason => { if (reason) end(); });
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return end();
      checking = true;
      void check().finally(() => { checking = false; });
    }, EVENT_SESSION_CHECK_MS);
    return { check, stop: () => clearInterval(timer) };
  }

  // Middleware has already resolved the session. The ticket is bound to its hash.
  function issueTicket(req, res) {
    const auth = authenticatedInstallation(req, res);
    if (!auth) return;
    const { innerHash: sessionHash, userId } = requestSession(req);
    for (const [key, entry] of tickets) if (entry.expiresAt <= Date.now()) tickets.delete(key);
    const ticket = crypto.randomBytes(24).toString("base64url");
    tickets.set(ticket, { userId, sessionHash, installationId: String(auth.beatgalerUserId), expiresAt: Date.now() + EVENT_TICKET_TTL_MS });
    return res.json({ ok: true, ticket, expires_in_ms: EVENT_TICKET_TTL_MS });
  }

  async function open(req, res) {
    let beatgalerUserId;
    try { beatgalerUserId = safeRequestId(req.query.beatgalerUserId, "installationId"); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    const sourceId = String(req.query.sourceId || "").slice(0, 160);
    const ticket = consumeTicket(req.query.ticket, beatgalerUserId);
    if (!ticket) return res.status(401).json({ error: "Event authorization expired. Reconnect." });
    if (res.destroyed) return; // Already closed, so it will not emit `close`. The ticket is spent.

    // Subscribe before redeeming. Until the stream opens, a change makes the pending answer stale. Afterwards, it
    // revalidates the stream against the session authority.
    let changes = 0;
    let stream = null;
    const unwatch = sessions.watchRevocations((userId, change) => {
      if (userId !== null && userId !== ticket.userId) return;
      changes += 1;
      if (stream && !mayRevoke(change, ticket)) return;
      void stream?.check();
    });
    res.once("close", () => { unwatch(); stream?.stop(); });

    // Only an answer, or a failure, that started after the last change counts. Without one, the answer is 503.
    let answer = null;
    for (let reads = 0; !answer && reads < REDEEM_READS; reads += 1) {
      const seen = changes;
      const latest = await refusalOf(ticket).then(code => ({ code }), () => ({ unavailable: true }));
      if (res.destroyed) return;
      if (seen === changes) answer = latest;
    }
    if (!answer || answer.unavailable) return sendSessionUnavailable(res);
    if (answer.code) return sendAuthorityFailure(res, answer);
    stream = watchStream(ticket, () => res.end());

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    res.write('event: ready\ndata: {"ok":true}\n\n');

    const client = addClient(beatgalerUserId, sourceId, res);
    const keepAlive = setInterval(() => {
      try { res.write(": keepalive\n\n"); } catch {}
    }, 25000);

    res.once("close", () => {
      clearInterval(keepAlive);
      removeClient(beatgalerUserId, client);
    });
  }

  return { issueTicket, open };
}

module.exports = { createEventStreams };
