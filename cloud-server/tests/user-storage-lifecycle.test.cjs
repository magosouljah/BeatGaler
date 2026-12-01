"use strict";

// E4c: the authority (here its real interface over a memory port) decides the vault of each account. MASTER is a double
// that uses the real deadlines. Its real classification and transport are covered in user-storage-master.test.cjs.
const assert = require("node:assert/strict");
const test = require("node:test");
const { setImmediate: turn } = require("node:timers/promises");
const { withMasterDeadline } = require("../master-storage-transport");
const { createSessionAuthority } = require("../session-authority");
const { createUserStorageLifecycle, isDefinitiveMissingStorageError } = require("../user-storage-lifecycle");
const { createMemorySessionPort } = require("./helpers/session-fixtures.cjs");

const UNAVAILABLE = { code: "SESSION_AUTHORITY_UNAVAILABLE", message: "SESSION_AUTHORITY_UNAVAILABLE" };
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const user = { id: "usr_one", username: "one" };
const stored = { telegram_chat_id: "-1001234567890", title: "Vault", created_at: new Date(7) };
const down = async () => { throw Object.assign(new Error("private SQL detail"), { code: "ECONNREFUSED" }); };

function harness({ callbackMs = 1000, limit = 450, retry = { windowMs: 40, delayMs: 2 }, userExists, ...overrides } = {}) {
  const port = createMemorySessionPort({ userExists });
  const events = [];
  const groups = new Map();
  const warnings = [];
  // `send` replaces the response of CreateChannel, which Telegram can have applied or not.
  const telegram = { sends: 0, clients: 0, maxClients: 0, send: null, searchHold: null };
  for (const name of ["readVault", "flush", "begin", "assign", "cancel"]) port.before[name] = async () => { events.push(name); };

  async function createPrivateUserStorageGroup({ username, accountId, beforeSend }) {
    telegram.clients += 1;
    telegram.maxClients = Math.max(telegram.maxClients, telegram.clients);
    try {
      events.push("search");
      await telegram.searchHold?.();
      if (groups.has(accountId)) return groups.get(accountId);
      try {
        await withMasterDeadline("callback", { callback: callbackMs }, signal => beforeSend({ signal }));
      } catch (error) {
        events.push("sealed");
        if (error?.code === "MASTER_DEADLINE_EXCEEDED") error.creationOutcome = "not_sent";
        throw error;
      }
      telegram.sends += 1;
      events.push("send");
      const create = () => {
        groups.set(accountId, { botApiChatId: -1009000000000 - telegram.sends, title: `${username} [BG:${accountId}]` });
        return groups.get(accountId);
      };
      return telegram.send ? await telegram.send(create) : create();
    } finally {
      telegram.clients -= 1;
    }
  }

  let clock = 1000;
  const lifecycle = createUserStorageLifecycle({
    validateStoredChatId(value) {
      if (!/^-100\d+$/.test(value)) throw new Error("Invalid Telegram storage chat id.");
      return Number(value);
    },
    createPrivateUserStorageGroup,
    verifyPrivateUserStorageGroup: async ({ botApiChatId }) => { events.push(`verify:${botApiChatId}`); },
    ensurePrivateUserStorageBotAbsent: async ({ botApiChatId, botUsername }) => { events.push(`cleanup:${botApiChatId}:${botUsername}`); },
    masterStorageReady: () => true,
    managerBotUsername: "001BeatGaler",
    storageGroupLimit: limit,
    vaults: createSessionAuthority(port).vaults,
    ensureEmptyIndexForStorage: async () => null,
    now: () => clock++,
    ...(retry && { retry }),
    logger: { warn: (...args) => warnings.push(args) },
    ...overrides,
  });
  return {
    port, events, groups, telegram, warnings, lifecycle,
    ensure: (options, account = user) => lifecycle.ensureAssigned(account, options),
    inputs: name => port.calls.filter(([operation]) => operation === name).map(([, input]) => input),
  };
}

// Waits a bounded number of turns, so that a broken guarantee is a failed assertion and not a hung test.
async function until(condition, message) {
  for (let i = 0; i < 10_000; i++) {
    if (condition()) return;
    await turn();
  }
  assert.fail(message);
}

// The result of a request that must succeed. A rejection is a failed assertion.
async function succeeds(request) {
  let value;
  await assert.doesNotReject(async () => { value = await request; });
  return value;
}

// Rejects the first `times` calls with a lock or pool failure, before applying them.
function failing(box, name, times) {
  const record = box.port.before[name];
  box.port.before[name] = async input => {
    await record(input);
    if (times-- > 0) await down();
  };
}

// Applies the command and loses its acknowledgement, once.
function losing(box, name) {
  box.port.after[name] = async () => { delete box.port.after[name]; await down(); };
}

test("an existing vault ends here: no legacy wait, no MASTER and no write", async () => {
  const box = harness({ masterStorageReady: () => assert.fail("MASTER must not gate a login") });
  box.port.vaultRows.set(user.id, stored);
  const beforeCreate = async () => assert.fail("there is nothing to create");
  assert.equal(await box.ensure({ beforeCreate }), stored);
  assert.deepEqual(box.events, ["readVault"]);
  // The vault that came with the session needs no other query.
  const own = { ...stored, telegram_chat_id: "-1005" };
  assert.equal(await box.ensure({ vault: own, beforeCreate }), own);
  assert.deepEqual(box.events, ["readVault"]);
  // An unusable vault is never replaced.
  box.port.vaultRows.set(user.id, { ...stored, telegram_chat_id: "malformed" });
  await assert.rejects(box.ensure(), /Invalid Telegram storage chat id/);
  assert.deepEqual(box.events, ["readVault", "readVault"]);
  // A copy in the local account decides nothing.
  const other = harness();
  assert.equal((await other.ensure({}, { ...user, storageChatId: "-1007" })).telegram_chat_id, "-1009000000001");
  assert.equal(other.port.vaultRows.get(user.id).telegram_chat_id, "-1009000000001");
  assert.deepEqual(Object.keys(box.lifecycle).sort(), ["ensureAssigned", "verifyForRecovery"], "nothing replaces a vault");
});

test("a PostgreSQL failure never means «no vault»: MASTER is not contacted", async () => {
  for (const [name, events] of [["readVault", ["readVault"]], ["flush", ["readVault", "flush"]]]) {
    const box = harness();
    failing(box, name, 1);
    await assert.rejects(box.ensure(), UNAVAILABLE);
    assert.deepEqual(box.events, events);
    assert.equal(box.telegram.maxClients, 0);
  }
  const unready = harness({ masterStorageReady: () => false });
  await assert.rejects(unready.ensure(), /Master Telegram storage account is not configured/);
  assert.deepEqual(unready.events, ["readVault"]);
});

test("adopting a group needs no check, attempt or capacity, and carries no attempt", async () => {
  const box = harness({ limit: 1 });
  box.port.vaultRows.set("usr_other", stored);
  box.groups.set(user.id, { botApiChatId: -1008, title: "Found" });
  const vault = await succeeds(box.ensure({ beforeCreate: async () => assert.fail("there is nothing to create") }));
  assert.deepEqual(vault, { telegram_chat_id: "-1008", title: "Found", created_at: new Date(1000) });
  assert.deepEqual(box.events, ["readVault", "flush", "search", "assign"]);
  assert.deepEqual(box.inputs("assign"), [{ userId: user.id, chatId: "-1008", title: "Found", createdAt: 1000 }]);
  assert.equal("attemptId" in box.inputs("assign")[0], false);

  // Not even after an uncertain send: the group that the search finds does not prove which attempt created it.
  const uncertain = harness();
  uncertain.telegram.send = async create => { create(); throw new Error("lost response"); };
  await assert.rejects(uncertain.ensure(), /lost response/);
  assert.equal((await uncertain.ensure()).telegram_chat_id, "-1009000000001");
  assert.equal("attemptId" in uncertain.inputs("assign")[0], false);
  assert.equal(uncertain.port.attempts.get(user.id).created_chat_id, null);
  assert.equal(uncertain.telegram.sends, 1);
});

test("creating: legacy wait → empty search → check → begin → one send → assign with the same attempt", async () => {
  const box = harness();
  const vault = await succeeds(box.ensure({ beforeCreate: async () => { box.events.push("check"); } }));
  assert.deepEqual(box.events, ["readVault", "flush", "search", "check", "begin", "send", "assign"]);
  const [begin] = box.inputs("begin");
  assert.match(begin.attemptId, UUID);
  assert.deepEqual(begin, { userId: user.id, attemptId: begin.attemptId, limit: 450 });
  assert.deepEqual(box.inputs("assign"), [{
    userId: user.id, chatId: "-1009000000001", title: "one [BG:usr_one]", createdAt: 1000, attemptId: begin.attemptId,
  }]);
  assert.equal(box.port.vaultRows.get(user.id), vault);
  // The attempt stays as evidence, and each begin has a new ID.
  assert.deepEqual(box.port.attempts.get(user.id), { attempt_id: begin.attemptId, created_chat_id: "-1009000000001" });
  await box.ensure({}, { id: "usr_two", username: "two" });
  assert.notEqual(box.inputs("begin")[1].attemptId, begin.attemptId);
});

test("only `create` sends: the other decisions stop it, and a pending attempt always does", async () => {
  // Another process assigned its vault after this read. It is read again, not sent.
  const assigned = harness();
  const record = assigned.port.before.begin;
  assigned.port.before.begin = async input => { assigned.port.vaultRows.set(user.id, stored); await record(input); };
  assert.equal(await succeeds(assigned.ensure()), stored);
  assert.deepEqual(assigned.events, ["readVault", "flush", "search", "begin", "sealed", "readVault"]);

  const pending = harness();
  pending.port.attempts.set(user.id, { attempt_id: "another", created_chat_id: null });
  for (let i = 1; i <= 2; i++) {
    await assert.rejects(pending.ensure(), error => {
      assert.equal(error.message, "A previous creation of this private storage has not been confirmed yet.");
      assert.equal(error.code, undefined, "signup must not expose a new code");
      return true;
    });
    assert.equal(pending.warnings.length, i);
  }
  // Only finding the group resolves it.
  pending.groups.set(user.id, { botApiChatId: -1008, title: "Found" });
  assert.equal((await pending.ensure()).telegram_chat_id, "-1008");

  const full = harness({ limit: 1 });
  full.port.vaultRows.set("usr_other", stored);
  await assert.rejects(full.ensure(), {
    message: "Master Telegram storage account is full (1 user groups). Add master account #2 before registering more users.",
  });
  const closed = harness();
  closed.port.vaults.begin = async () => ({ status: "closed" });
  await assert.rejects(closed.ensure(), error => {
    assert.deepEqual([error.message, error.code], ["New private storage cannot be created at the moment.", undefined]);
    return true;
  });
  closed.groups.set(user.id, { botApiChatId: -1008, title: "Found" });
  assert.equal((await closed.ensure()).telegram_chat_id, "-1008", "a closed creation still adopts");

  const unknown = harness();
  unknown.port.vaults.begin = async () => ({ status: "other" });
  await assert.rejects(unknown.ensure(), /not authorized/);
  for (const box of [assigned, pending, full, closed, unknown]) {
    assert.equal(box.telegram.sends, 0);
    assert.equal(box.inputs("cancel").length, 0, "only an own attempt can be cancelled");
    assert.equal(box.warnings.flat().join().includes(user.id), false);
  }
});

test("begin without an answer never sends; its own attempt is cancelled, with bounded retries", async () => {
  for (const [applied, lockFailures] of [[false, 0], [true, 0], [true, 3]]) {
    const box = harness({ retry: { windowMs: 2000, delayMs: 1 } });
    if (applied) losing(box, "begin"); else failing(box, "begin", 1);
    failing(box, "cancel", lockFailures);
    await assert.rejects(box.ensure(), UNAVAILABLE);
    assert.equal(box.telegram.sends, 0);
    const [{ attemptId }] = box.inputs("begin");
    const cancels = box.inputs("cancel");
    assert.equal(cancels.length, lockFailures + 1);
    for (const input of cancels) assert.deepEqual(input, { userId: user.id, attemptId });
    assert.ok(box.events.indexOf("sealed") < box.events.indexOf("cancel"), "MASTER is sealed first");
    assert.equal(box.port.attempts.size, 0);
    // The next request gets a new attempt.
    await box.ensure();
    assert.equal(box.telegram.sends, 1);
    assert.notEqual(box.inputs("begin")[1].attemptId, attemptId);
  }
});

test("if the cancellation cannot be proven, the attempt stays and nobody creates again", async () => {
  const exhausted = harness({ retry: { windowMs: 30, delayMs: 10 } });
  losing(exhausted, "begin");
  failing(exhausted, "cancel", Infinity);
  await assert.rejects(exhausted.ensure(), UNAVAILABLE);
  const cancels = exhausted.inputs("cancel").length;
  assert.ok(cancels >= 1 && cancels <= 4, `${cancels} cancellations`);

  // Without the user row, another try could not help either.
  const deleted = harness();
  losing(deleted, "begin");
  deleted.port.before.cancel = async () => { throw Object.assign(new Error("gone"), { code: "SESSION_INVALID" }); };
  await assert.rejects(deleted.ensure(), UNAVAILABLE);
  assert.equal(deleted.inputs("cancel").length, 1);

  for (const box of [exhausted, deleted]) {
    assert.deepEqual(box.warnings, [["[storage] an unused vault creation attempt could not be cancelled and needs review."]]);
    assert.equal(box.port.attempts.size, 1);
    delete box.port.before.cancel;
    await assert.rejects(box.ensure(), /has not been confirmed yet/);
    assert.equal(box.telegram.sends, 0);
  }

  // A deleted account has no attempt to cancel.
  const gone = harness({ userExists: () => false });
  await assert.rejects(gone.ensure(), { code: "SESSION_INVALID" });
  assert.deepEqual([gone.telegram.sends, gone.inputs("cancel").length], [0, 0]);
});

test("after the authorization, only `not_sent` and `definitive_rejection` cancel", async () => {
  for (const [outcome, cancels] of [
    ["not_sent", true], ["definitive_rejection", true], ["uncertain", false], [undefined, false], ["anything else", false],
  ]) {
    const box = harness();
    const failure = Object.freeze(Object.assign(new Error("Telegram failed"), { creationOutcome: outcome }));
    box.telegram.send = async () => { throw failure; };
    await assert.rejects(box.ensure(), error => error === failure);
    assert.equal(box.inputs("cancel").length, cancels ? 1 : 0, String(outcome));
    assert.equal(box.port.attempts.size, cancels ? 0 : 1, String(outcome));
    box.telegram.send = null;
    if (cancels) await box.ensure();
    else await assert.rejects(box.ensure(), /has not been confirmed yet/);
    assert.equal(box.telegram.sends, cancels ? 2 : 1);
  }
  // A rejection without an object cannot prove anything.
  const primitive = harness();
  primitive.telegram.send = () => Promise.reject(null);
  await assert.rejects(primitive.ensure(), error => error === null);
  assert.equal(primitive.port.attempts.size, 1);
});

test("a created group is saved with bounded, identical retries and no other send", async () => {
  for (const [failures, lost] of [[3, false], [0, true]]) {
    const box = harness({ retry: { windowMs: 2000, delayMs: 1 } });
    failing(box, "assign", failures);
    if (lost) losing(box, "assign");
    const vault = await succeeds(box.ensure());
    const inputs = box.inputs("assign");
    assert.equal(inputs.length, failures + (lost ? 2 : 1));
    for (const input of inputs) assert.deepEqual(input, inputs[0], "same chat, title, date and attempt");
    assert.deepEqual(vault, { telegram_chat_id: inputs[0].chatId, title: inputs[0].title, created_at: new Date(1000) });
    assert.equal(box.telegram.sends, 1);
    assert.equal(box.inputs("cancel").length, 0);
  }

  // If they run out, the attempt and the group remain. The next request finds the group.
  const exhausted = harness({ retry: { windowMs: 30, delayMs: 10 } });
  const record = exhausted.port.before.assign;
  failing(exhausted, "assign", Infinity);
  await assert.rejects(exhausted.ensure(), UNAVAILABLE);
  const tries = exhausted.inputs("assign").length;
  assert.ok(tries >= 1 && tries <= 4, `${tries} assignments`);
  assert.equal(exhausted.inputs("cancel").length, 0);
  assert.equal(exhausted.port.attempts.size, 1);
  exhausted.port.before.assign = record;
  assert.equal((await exhausted.ensure()).telegram_chat_id, "-1009000000001");
  assert.equal(exhausted.telegram.sends, 1);

  // A deleted account keeps its evidence and is not retried.
  let exists = true;
  const deleted = harness({ userExists: () => exists });
  deleted.telegram.send = async create => { exists = false; return create(); };
  await assert.rejects(deleted.ensure(), { code: "SESSION_INVALID" });
  assert.equal(deleted.inputs("assign").length, 1);
  assert.equal(deleted.port.attempts.get(user.id).created_chat_id, "-1009000000001");
  assert.equal(deleted.port.vaultRows.size, 0);
  assert.equal(deleted.inputs("cancel").length, 0);
});

test("the retry window outlasts the 5 s after which PostgreSQL ends an orphaned transaction", async t => {
  for (const [name, freed] of [["assign", true], ["cancel", true], ["assign", false]]) {
    const box = harness({ retry: null });
    let elapsed = 0;
    const { mock } = t.mock.method(performance, "now", () => elapsed);
    box.port.before[name] = async () => {
      elapsed += 1900; // Each try waits for the lock and its witness.
      if (!freed || elapsed < 5500) await down();
    };
    if (name === "cancel") losing(box, "begin");
    if (name === "cancel" || !freed) await assert.rejects(box.ensure(), UNAVAILABLE);
    else assert.equal((await succeeds(box.ensure())).telegram_chat_id, "-1009000000001");
    mock.restore();
    assert.equal(box.inputs(name).length, freed ? 3 : 5, `${name}: bounded`);
    if (name === "cancel") assert.equal(box.port.attempts.size, 0);
  }
});

test("a conflict keeps the confirmed vault and the evidence of the leftover group", async () => {
  const box = harness();
  box.telegram.send = async create => { box.port.vaultRows.set(user.id, stored); return create(); };
  assert.equal(await box.ensure(), stored);
  assert.equal(box.port.vaultRows.get(user.id), stored);
  assert.equal(box.port.attempts.get(user.id).created_chat_id, "-1009000000001");
  assert.deepEqual(box.warnings, [["[storage] a vault assignment conflicted: the confirmed vault was kept."]]);

  // The chat belongs to another account, or its vault cannot be read: an error, never another group.
  for (const broken of [false, true]) {
    const foreign = harness();
    foreign.groups.set(user.id, { botApiChatId: stored.telegram_chat_id, title: "Foreign" });
    foreign.port.vaultRows.set("usr_other", stored);
    if (broken) foreign.port.after.assign = async () => { foreign.port.before.readVault = down; };
    await assert.rejects(foreign.ensure(), broken ? UNAVAILABLE : /could not be assigned to this account/);
    assert.equal(foreign.port.vaultRows.has(user.id), false);
    assert.equal(foreign.telegram.sends, 0);
  }
});

test("P2: a check that outlives the deadline never reaches begin, and only fails its caller", { timeout: 10_000 }, async () => {
  const box = harness({ callbackMs: 20 });
  const slow = Promise.withResolvers();
  const first = box.ensure({ beforeCreate: () => slow.promise });
  const failed = assert.rejects(first, { code: "MASTER_DEADLINE_EXCEEDED" });
  await turn();
  const login = box.ensure();
  await failed;
  // The other caller does not inherit the failure. The abandoned check cannot authorize anything when it ends.
  assert.equal((await succeeds(login)).telegram_chat_id, "-1009000000001");
  slow.resolve();
  for (let i = 0; i < 5; i++) await turn();
  assert.equal(box.inputs("begin").length, 1);
  assert.equal(box.inputs("cancel").length, 0, "there is no attempt to cancel");
  assert.deepEqual([box.telegram.sends, box.telegram.maxClients], [1, 1]);

  // A late rejection is observed too.
  const rejected = harness({ callbackMs: 10 });
  const late = Promise.withResolvers();
  await assert.rejects(rejected.ensure({ beforeCreate: () => late.promise }), { code: "MASTER_DEADLINE_EXCEEDED" });
  late.reject(new Error("late"));
  await turn();
  assert.deepEqual([rejected.inputs("begin").length, rejected.telegram.sends], [0, 0]);
});

test("P2: begin outlives the deadline: MASTER is sealed, begin settles, and only then is it cancelled", { timeout: 10_000 }, async () => {
  for (const outcome of ["create", "lost", "refused", "assigned", "deleted"]) {
    const box = harness({ callbackMs: 20 });
    const waiting = Promise.withResolvers(); // The pool is full.
    const record = box.port.before.begin;
    box.port.before.begin = async input => {
      await record(input);
      await waiting.promise;
      if (outcome === "refused") await down();
      if (outcome === "deleted") throw Object.assign(new Error("gone"), { code: "SESSION_INVALID" });
      if (outcome === "assigned") box.port.vaultRows.set(user.id, stored);
    };
    if (outcome === "lost") losing(box, "begin");
    let settled = false;
    const request = box.ensure().finally(() => { settled = true; });
    request.catch(() => {});
    await until(() => box.events.includes("sealed") || settled, "MASTER is not sealed");
    for (let i = 0; i < 20; i++) await turn();
    assert.equal(settled, false, `${outcome}: waits for begin`);
    assert.equal(box.inputs("cancel").length, 0, `${outcome}: cannot cancel before begin settles`);
    waiting.resolve();
    if (outcome === "assigned") assert.equal(await request, stored);
    else await assert.rejects(request, { code: "MASTER_DEADLINE_EXCEEDED" });
    assert.equal(box.inputs("cancel").length, ["create", "lost", "refused"].includes(outcome) ? 1 : 0, outcome);
    assert.equal(box.port.attempts.size, 0, outcome);
    assert.equal(box.telegram.sends, 0);
  }
});

test("a caller's own refusal is not shared: each waiter reads the authority and runs its own check", async () => {
  const box = harness();
  const refused = new Error("reservation lost");
  const gate = Promise.withResolvers();
  const checks = [];
  const check = (name, error) => ({ beforeCreate: async () => { checks.push(name); if (error) throw error; } });
  const first = box.ensure({ beforeCreate: async () => { checks.push("first"); await gate.promise; throw refused; } });
  const others = [box.ensure(check("second", refused)), box.ensure(check("third")), box.ensure()];
  await until(() => checks.length, "the first check did not run");
  const reads = () => box.events.filter(name => name === "readVault").length;
  assert.equal(reads(), 4);
  gate.resolve();
  const results = await Promise.allSettled([first, ...others]);
  const vault = box.port.vaultRows.get(user.id);
  assert.deepEqual(results.map(result => result.reason ?? result.value), [refused, refused, vault, vault]);
  assert.deepEqual(checks, ["first", "second", "third"]);
  assert.equal(reads(), 4 + 3 + 2, "each refusal makes the remaining waiters read again");
  assert.deepEqual([box.telegram.sends, box.telegram.maxClients], [1, 1]);
  assert.equal(box.inputs("begin").length, 1);

  // If another process assigned the vault meanwhile, that read is enough.
  const elsewhere = harness();
  const hold = Promise.withResolvers();
  const loser = elsewhere.ensure({ beforeCreate: async () => { await hold.promise; throw refused; } });
  const lost = assert.rejects(loser, error => error === refused);
  const login = elsewhere.ensure(check("not needed", new Error("must not run")));
  await until(() => elsewhere.events.includes("search"), "no search");
  elsewhere.port.vaultRows.set(user.id, stored);
  hold.resolve();
  await lost;
  assert.equal(await login, stored);
  assert.equal(elsewhere.events.filter(name => name === "search").length, 1);
});

test("any refusal value reaches its caller unchanged, and is not shared", async () => {
  for (const refusal of ["refused", null, undefined, 0, Object.freeze(new Error("frozen"))]) {
    const box = harness();
    const [first, second] = await Promise.allSettled([
      box.ensure({ beforeCreate: async () => { throw refusal; } }), box.ensure({ beforeCreate: async () => {} }),
    ]);
    assert.deepEqual([first.status, first.reason], ["rejected", refusal]);
    assert.deepEqual([second.status, second.value], ["fulfilled", box.port.vaultRows.get(user.id)], String(refusal));
    assert.equal(box.telegram.sends, 1);
    assert.equal(box.inputs("cancel").length, 0);
  }
});

test("confirmed results and PostgreSQL or Telegram failures are shared, and nobody repeats them", async () => {
  const reused = new Error("reused");
  // The same error object can refuse one flight and fail the next one.
  for (const [stage, prepare, matches] of [
    ["success", () => {}, null],
    ["flush", box => failing(box, "flush", 1), error => error.code === UNAVAILABLE.code],
    ["search", box => { box.telegram.searchHold = async () => { throw reused; }; }, error => error === reused],
    ["begin", box => losing(box, "begin"), error => error.code === UNAVAILABLE.code],
    ["full", box => { for (let i = 1; i <= 450; i++) box.port.vaultRows.set(`usr_${i}`, { ...stored, telegram_chat_id: `-100${i}` }); },
      error => /is full/.test(error.message)],
    ["send", box => { box.telegram.send = async () => { throw reused; }; }, error => error === reused],
    ["assign", box => failing(box, "assign", Infinity), error => error.code === UNAVAILABLE.code],
  ]) {
    for (const order of [["oauth", null, "signup"], [null, "oauth", "signup"], ["signup", "oauth", null]]) {
      const box = harness();
      await assert.rejects(box.ensure({ beforeCreate: async () => { throw reused; } }), error => error === reused);
      box.events.length = 0;
      prepare(box);
      const checks = [];
      const results = await Promise.allSettled(order.map(name => box.ensure(
        name ? { beforeCreate: async () => { checks.push(name); } } : undefined,
      )));
      for (const result of results) {
        if (!matches) assert.equal(result.value, box.port.vaultRows.get(user.id));
        else assert.ok(result.reason === results[0].reason && matches(result.reason), `${stage}: ${result.reason}`);
      }
      assert.equal(box.events.filter(name => name === "search").length, stage === "flush" ? 0 : 1, stage);
      assert.equal(box.telegram.sends, ["success", "send", "assign"].includes(stage) ? 1 : 0, stage);
      assert.deepEqual(checks, order[0] && !["flush", "search"].includes(stage) ? [order[0]] : [], stage);
    }
  }
});

test("one MASTER client per user, but users do not wait for each other; nor does a vault that PostgreSQL returns", async () => {
  const box = harness();
  const hold = Promise.withResolvers();
  box.telegram.searchHold = () => hold.promise;
  const waiting = [box.ensure(), box.ensure()];
  await until(() => box.events.includes("search"), "no search");
  const other = box.ensure({}, { id: "usr_two", username: "two" });
  await until(() => box.events.filter(name => name === "search").length === 2, "the second user waits for the first");
  assert.equal(box.telegram.clients, 2);
  // The flight is not an authority: a confirmed vault is returned at once.
  box.port.vaultRows.set(user.id, stored);
  let current;
  box.ensure().then(vault => { current = vault; }, () => {});
  await until(() => current, "the vault that PostgreSQL returns waits for the flight");
  assert.equal(current, stored);
  hold.resolve();
  for (const vault of await Promise.all(waiting)) assert.equal(vault, stored);
  await other;
  assert.equal(box.telegram.sends, 1);
});

test("the limit, the dependencies and the whole authority are validated at startup", () => {
  for (const limit of [NaN, 1.5, 0, "450"]) assert.throws(() => harness({ limit }), /positive safe integer/);
  assert.throws(() => harness({ createPrivateUserStorageGroup: null }), /createPrivateUserStorageGroup must be a function/);
  const { vaults } = createSessionAuthority(createMemorySessionPort());
  for (const name of Object.keys(vaults)) {
    assert.throws(() => harness({ vaults: { ...vaults, [name]: undefined } }), new RegExp(`vaults.${name} must be a function`));
  }
});

test("recovery classification never changes a vault", async () => {
  assert.equal(isDefinitiveMissingStorageError(new Error("CHANNEL_INVALID")), true);
  assert.equal(isDefinitiveMissingStorageError(new Error("ETIMEDOUT")), false);
  for (const [failure, status, definitive] of [
    [Object.assign(new Error("x"), { errorMessage: "CHANNEL_PRIVATE" }), "missing", true],
    [new Error("ETIMEDOUT"), "unavailable", false],
    [null, "healthy", false],
  ]) {
    const box = harness({ ...(failure && { verifyPrivateUserStorageGroup: async () => { throw failure; } }) });
    const result = await box.lifecycle.verifyForRecovery({ username: "one", vault: stored });
    assert.deepEqual([result.status, result.definitive, result.account], [status, definitive, stored]);
    assert.deepEqual(box.events, failure ? [] : ["verify:-1001234567890", "cleanup:-1001234567890:001BeatGaler"]);
    assert.deepEqual(box.port.calls, []);
  }
  assert.deepEqual(await harness().lifecycle.verifyForRecovery({ username: "one", vault: null }),
    { status: "unprovisioned", definitive: false });
});
