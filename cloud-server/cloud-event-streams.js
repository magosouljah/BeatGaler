"use strict";

const crypto = require("crypto");
const { requestSession, sendSessionInvalid, sendSessionUnavailable } = require("./session-authority");

const EVENT_TICKET_TTL_MS = 60 * 1000;
const EVENT_SESSION_CHECK_MS = 60 * 1000;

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

  async function isLive({ sessionHash, userId }) {
    return String((await sessions.resolve(sessionHash))?.user_id || "") === userId;
  }

  // Calls `close` when this session stops being live or the authority cannot confirm it: after a revocation in this
  // process and, for any other change, every minute. A periodic check still pending after a minute also closes it.
  function watchSession(ticket, close, onRevocation = () => {}) {
    const check = () => isLive(ticket).catch(() => false).then(live => { if (!live) close(); });
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return close();
      checking = true;
      void check().finally(() => { checking = false; });
    }, EVENT_SESSION_CHECK_MS);
    const unwatch = sessions.watchRevocations(userId => {
      if (userId !== ticket.userId) return;
      onRevocation();
      void check();
    });
    return () => { clearInterval(timer); unwatch(); };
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

    // Start watching before redeeming the ticket, so a revocation during that query also rejects it.
    let revoked = false;
    let revocations = 0;
    let close = () => { revoked = true; };
    res.once("close", watchSession(ticket, () => close(), () => { revocations += 1; }));
    let live;
    try {
      // An answer that was already pending when a revocation finished may predate it, so ask again.
      let asked;
      do {
        asked = revocations;
        live = await isLive(ticket);
      } while (live && !revoked && !res.destroyed && asked !== revocations);
    } catch { return sendSessionUnavailable(res); }
    if (res.destroyed) return;
    if (revoked || !live) return sendSessionInvalid(res);
    close = () => res.end();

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
