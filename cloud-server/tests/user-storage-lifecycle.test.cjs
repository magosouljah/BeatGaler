"use strict";

const assert = require("node:assert/strict");
const { createUserStorageLifecycle, isDefinitiveMissingStorageError } = require("../user-storage-lifecycle");

function harness(overrides = {}) {
  const calls = [];
  let nextChat = 9001;
  const dependencies = {
    validateStoredChatId(value) {
      const text = String(value || "");
      if (!/^-100\d+$/.test(text)) throw new Error("Invalid Telegram storage chat id.");
      return Number(text);
    },
    async createPrivateUserStorageGroup({ username, accountId }) {
      calls.push(["create", username, accountId]);
      return { botApiChatId: Number(`-100${nextChat++}`), title: `BeatGaler @${username}` };
    },
    async verifyPrivateUserStorageGroup({ botApiChatId }) {
      calls.push(["verify", String(botApiChatId)]);
      return { ok: true };
    },
    async ensurePrivateUserStorageBotAbsent({ botApiChatId, botUsername }) {
      calls.push(["cleanup", String(botApiChatId), botUsername]);
      return false;
    },
    masterStorageReady: () => true,
    managerBotUsername: "001BeatGaler",
    storageGroupLimit: 500,
    getProvisionedStorageCount: () => 0,
    saveAuthData: () => calls.push(["save"]),
    clearStorageBindingsForUser: user => calls.push(["clear", user.id]),
    rebindStorageBindingsForUser: user => calls.push(["rebind", user.id, user.storageChatId]),
    ensureEmptyIndexForStorage: async account => calls.push(["index", account.storageChatId]),
    now: () => 123456,
    logger: { warn: (...args) => calls.push(["warn", ...args]) },
    ...overrides,
  };
  return { calls, lifecycle: createUserStorageLifecycle(dependencies) };
}

(async () => {
  assert.equal(isDefinitiveMissingStorageError(new Error("CHANNEL_INVALID")), true);
  assert.equal(isDefinitiveMissingStorageError(new Error("ETIMEDOUT")), false);

  {
    const { calls, lifecycle } = harness({
      verifyPrivateUserStorageGroup: async () => { throw new Error("MASTER must not verify on login"); },
      ensurePrivateUserStorageBotAbsent: async () => { throw new Error("MASTER cleanup must not run on login"); },
      masterStorageReady: () => { throw new Error("MASTER health must not gate login"); },
    });
    const user = { id: "existing", username: "existing", storageChatId: "-10012345", storageChatTitle: "Existing" };
    await lifecycle.ensureAssigned(user);
    assert.deepEqual(calls, []);
    assert.equal(user.storageChatId, "-10012345");
  }

  {
    const { calls, lifecycle } = harness();
    const user = { id: "new", username: "new", storageChatId: null };
    await lifecycle.ensureAssigned(user);
    assert.match(user.storageChatId, /^-100\d+$/);
    assert.equal(user.storageCreatedAt, 123456);
    assert.equal(calls.filter(call => call[0] === "create").length, 1);
    assert.equal(calls.filter(call => call[0] === "rebind").length, 1);
    assert.equal(calls.filter(call => call[0] === "verify").length, 0);
    assert.equal(calls.filter(call => call[0] === "cleanup").length, 0);
  }

  {
    // A caller's own refusal is not shared: each waiter runs its own check, and only one group is created.
    for (const durable of [false, true]) {
      const { calls, lifecycle } = harness({
        saveAuthData: () => { calls.push(["save"]); },
        ...(durable && { writeIdentityVault: async () => {} }),
      });
      const user = { id: "shared", username: "shared", storageChatId: null };
      const refused = new Error("reservation lost");
      const gate = Promise.withResolvers();
      const checks = [];
      const check = (name, error) => ({ beforeCreate: async () => { checks.push(name); if (error) throw error; } });
      const first = lifecycle.ensureAssigned(user, { beforeCreate: async () => { checks.push("first"); await gate.promise; throw refused; } });
      const second = lifecycle.ensureAssigned(user, check("second", refused));
      const third = lifecycle.ensureAssigned(user, check("third"));
      const login = lifecycle.ensureAssigned(user);
      gate.resolve();
      const results = await Promise.allSettled([first, second, third, login]);
      assert.deepEqual(results.map(result => result.reason ?? result.value), [refused, refused, user, user]);
      assert.deepEqual(checks, ["first", "second", "third"]);
      assert.equal(calls.filter(([name]) => name === "create").length, 1);
    }

    // A failure during the creation is shared, and nobody repeats it.
    let creates = 0;
    const telegram = new Error("Telegram failed");
    const { lifecycle } = harness({ createPrivateUserStorageGroup: async () => { creates += 1; throw telegram; } });
    const user = { id: "failed", username: "failed", storageChatId: null };
    const waiters = [1, 2, 3].map(() => lifecycle.ensureAssigned(user, { beforeCreate: async () => {} }));
    for (const result of await Promise.allSettled(waiters)) assert.equal(result.reason, telegram);
    assert.equal(creates, 1);
  }

  {
    // Any refusal value reaches its caller unchanged, and is not shared.
    for (const refusal of ["refused", null, undefined, 0, Object.freeze(new Error("frozen"))]) {
      const { calls, lifecycle } = harness();
      const user = { id: "any-refusal", username: "any-refusal", storageChatId: null };
      const [first, second] = await Promise.allSettled([
        lifecycle.ensureAssigned(user, { beforeCreate: async () => { throw refusal; } }),
        lifecycle.ensureAssigned(user, { beforeCreate: async () => {} }),
      ]);
      assert.equal(first.status, "rejected");
      assert.equal(first.reason, refusal);
      assert.deepEqual([second.status, second.value], ["fulfilled", user], String(refusal));
      assert.equal(calls.filter(([name]) => name === "create").length, 1);
    }

    // One error object can refuse a flight and, in the next one, be a failure during or after Telegram. That failure is
    // shared, and nobody repeats the creation.
    for (const stage of ["during", "after"]) {
      const reused = new Error("reused");
      let creates = 0;
      const { lifecycle } = harness({
        createPrivateUserStorageGroup: async () => {
          creates += 1;
          if (stage === "during") throw reused;
          return { botApiChatId: -1009001, title: "created" };
        },
        saveAuthData: () => {
          user.storageChatId = null; // The save failed, so the next caller would create another group.
          throw reused;
        },
      });
      const user = { id: "reused", username: "reused", storageChatId: null };
      await assert.rejects(lifecycle.ensureAssigned(user, { beforeCreate: async () => { throw reused; } }), error => error === reused);
      const waiters = [1, 2, 3].map(() => lifecycle.ensureAssigned(user, { beforeCreate: async () => {} }));
      for (const result of await Promise.allSettled(waiters)) assert.equal(result.reason, reused);
      assert.equal(creates, 1, `${stage} Telegram`);
    }
  }

  {
    // The check runs right before the external effect. If it fails, nothing is created and a later call can try again.
    const { calls, lifecycle } = harness();
    const user = { id: "guarded", username: "guarded", storageChatId: null };
    const lost = new Error("reservation lost");
    await assert.rejects(lifecycle.ensureAssigned(user, { beforeCreate: async () => { throw lost; } }), error => error === lost);
    assert.deepEqual(calls, []);
    assert.equal(user.storageChatId, null);
    await lifecycle.ensureAssigned(user, { beforeCreate: async () => { calls.push(["check"]); } });
    assert.deepEqual(calls.slice(0, 2), [["check"], ["create", "guarded", "guarded"]]);
    await lifecycle.ensureAssigned(user, { beforeCreate: async () => assert.fail("no group to create") });
  }

  {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let creates = 0;
    const { lifecycle } = harness({
      createPrivateUserStorageGroup: async ({ username }) => {
        creates += 1;
        await gate;
        return { botApiChatId: -10077777, title: `BeatGaler @${username}` };
      },
    });
    const user = { id: "concurrent", username: "concurrent", storageChatId: null };
    const one = lifecycle.ensureAssigned(user);
    const two = lifecycle.ensureAssigned(user);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(creates, 1);
    release();
    await Promise.all([one, two]);
    assert.equal(creates, 1);
    assert.equal(user.storageChatId, "-10077777");
  }

  {
    const commitStarted = Promise.withResolvers();
    const commit = Promise.withResolvers();
    const { calls, lifecycle } = harness({
      saveAuthData: write => write(),
      writeIdentityVault: () => {
        commitStarted.resolve();
        return commit.promise;
      },
    });
    const user = { id: "durable", username: "durable", storageChatId: null };
    const first = lifecycle.ensureAssigned(user);
    await commitStarted.promise;
    let concurrentFinished = false;
    const concurrent = lifecycle.ensureAssigned(user).then(() => { concurrentFinished = true; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(concurrentFinished, false, "concurrent storage lookup waits for the same vault COMMIT");
    } finally {
      commit.resolve();
      await Promise.all([first, concurrent]);
    }
    assert.equal(calls.filter(call => call[0] === "create").length, 1);
  }

  {
    const user = { id: "missing", username: "missing", storageChatId: "-10022222", storageChatTitle: "Old" };
    const { calls, lifecycle } = harness({
      verifyPrivateUserStorageGroup: async () => { throw Object.assign(new Error("CHANNEL_PRIVATE"), { errorMessage: "CHANNEL_PRIVATE" }); },
    });
    const result = await lifecycle.verifyForRecovery(user);
    assert.equal(result.status, "missing");
    assert.equal(result.definitive, true);
    assert.equal(user.storageChatId, "-10022222");
    assert.equal(calls.some(call => call[0] === "create"), false);
    assert.equal(calls.some(call => call[0] === "clear"), false);
  }

  {
    const user = { id: "transient", username: "transient", storageChatId: "-10033333" };
    const { calls, lifecycle } = harness({
      verifyPrivateUserStorageGroup: async () => { throw new Error("ETIMEDOUT"); },
    });
    const result = await lifecycle.verifyForRecovery(user);
    assert.equal(result.status, "unavailable");
    assert.equal(result.definitive, false);
    assert.equal(user.storageChatId, "-10033333");
    assert.equal(calls.some(call => call[0] === "create"), false);
    assert.equal(calls.some(call => call[0] === "clear"), false);
  }

  {
    const user = { id: "maintenance", username: "maintenance", storageChatId: "-10044444" };
    const { calls, lifecycle } = harness();
    const result = await lifecycle.verifyForRecovery(user);
    assert.equal(result.status, "healthy");
    assert.equal(calls.filter(call => call[0] === "verify").length, 1);
    assert.equal(calls.filter(call => call[0] === "cleanup").length, 1);
  }

  {
    let creates = 0;
    const user = { id: "recover", username: "recover", storageChatId: "-10055555", storageChatTitle: "Deleted" };
    const { calls, lifecycle } = harness({
      verifyPrivateUserStorageGroup: async () => { throw new Error("group chat was deleted"); },
      createPrivateUserStorageGroup: async ({ username }) => {
        creates += 1;
        await new Promise(resolve => setTimeout(resolve, 10));
        return { botApiChatId: -10066666, title: `BeatGaler @${username}` };
      },
    });
    const one = lifecycle.recoverMissing(user, { expectedStorageChatId: "-10055555" });
    const two = lifecycle.recoverMissing(user, { expectedStorageChatId: "-10055555" });
    const [first, second] = await Promise.allSettled([one, two]);
    assert.equal(first.status, "fulfilled");
    assert.equal(second.status, "fulfilled");
    assert.equal(creates, 1);
    assert.equal(user.storageChatId, "-10066666");
    assert.equal(calls.filter(call => call[0] === "clear").length, 1);
    assert.equal(calls.filter(call => call[0] === "rebind").length, 1);
  }

  {
    const commitStarted = Promise.withResolvers();
    const commit = Promise.withResolvers();
    const user = { id: "recover-durable", username: "recover-durable", storageChatId: "-10055555" };
    const { calls, lifecycle } = harness({
      verifyPrivateUserStorageGroup: async () => { throw new Error("CHANNEL_PRIVATE"); },
      saveAuthData: write => write(),
      writeIdentityVault: () => {
        if (user.storageChatId !== null) return Promise.resolve();
        commitStarted.resolve();
        return commit.promise;
      },
    });
    let recoveryFinished = false;
    const recovery = lifecycle.recoverMissing(user, { expectedStorageChatId: user.storageChatId })
      .then(result => {
        recoveryFinished = true;
        return result;
      });
    try {
      await Promise.race([commitStarted.promise, recovery.then(() => assert.fail("missing vault removal write"))]);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(recoveryFinished, false, "recovery must wait for the old vault removal COMMIT");
      assert.deepEqual(calls, [], "clearing bindings and provisioning must wait for the removal COMMIT");
    } finally {
      commit.resolve();
      await recovery;
    }
    assert.equal(user.storageChatId, "-1009001");
  }

  {
    const user = { id: "no-recover-on-transient", username: "no-recover-on-transient", storageChatId: "-10077777" };
    const { calls, lifecycle } = harness({
      verifyPrivateUserStorageGroup: async () => { throw new Error("ECONNRESET"); },
    });
    await assert.rejects(
      lifecycle.recoverMissing(user, { expectedStorageChatId: "-10077777" }),
      /requires a definitive missing-vault verification/,
    );
    assert.equal(user.storageChatId, "-10077777");
    assert.equal(calls.some(call => call[0] === "create"), false);
    assert.equal(calls.some(call => call[0] === "clear"), false);
  }

  console.log("PASS: user storage assignment, recovery classification and single-flight invariants");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
