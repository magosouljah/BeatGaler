'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { Pool } = require('pg');
const { createPendingSignupRuntime } = require('../pending-signup-runtime');
const { createPendingSignupService } = require('../pending-signup-service');
const { createSignupActivationCoordinator } = require('../signup-activation-coordinator');
const { createPostgresSessionPort } = require('../identity-store');
const { createSessionAuthority } = require('../session-authority');

async function main() {
  const groups = JSON.parse(process.env.TEST_TELEGRAM_GROUPS || '[]');
  let createAttempts = 0;
  class CreateChannel { constructor(input) { Object.assign(this, input); } }
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'telegram') return { TelegramClient: class {
      constructor(_session, _id, _hash, { networkSocket }) {
        this.socket = new networkSocket();
      }
      setLogLevel() {}
      async connect() { await this.socket.connect(); }
      async disconnect() {}
      destroy = this.disconnect;
      async getDialogs() { return Object.assign(groups.map(entity => ({ entity })), { total: groups.length }); }
      iterDialogs() {
        return {
          total: groups.length,
          async *[Symbol.asyncIterator]() { for (const entity of groups) yield { entity }; },
        };
      }
      async invoke(requestObject) {
        if (requestObject instanceof CreateChannel) {
          this.socket.write(Buffer.alloc(0));
          createAttempts += 1;
          if (process.env.TEST_CRASH_AFTER_TELEGRAM === '1') {
            const entity = { id: 900001, title: requestObject.title, className: 'Channel', creator: true,
              megagroup: true, forum: true };
            fs.writeFileSync(process.env.TEST_TELEGRAM_GROUP_FILE,
              JSON.stringify([...groups, entity]));
            process.exit(82); // Simulate process death after Telegram accepted CreateChannel.
          }
          throw new Error('retry attempted a duplicate Telegram CreateChannel');
        }
        return {};
      }
    }, Api: { updates: { GetState: class {} }, channels: { CreateChannel } },
    extensions: { PromisedNetSockets: class { connect() {} write() {} close() {} } } };
    if (request === 'telegram/sessions') return { StringSession: class {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  process.env.BEATGALER_MASTER_SESSION = 'activation-test-session';
  process.env.TELEGRAM_API_ID = '12345';
  process.env.TELEGRAM_API_HASH = 'activation-test-hash';
  const { createPrivateUserStorageGroup } = require('../master-storage');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false, max: 6 });
  const pepper = 'activation-integration-pepper-32-bytes';
  const runtime = createPendingSignupRuntime({ pool, keyring: { key: Buffer.alloc(32, 7), keyVersion: 1 },
    env: { BEATGALER_SIGNUP_PEPPER: pepper } });
  const service = createPendingSignupService({ pool, runtime, env: { BEATGALER_SIGNUP_PEPPER: pepper } });
  let local = null;
  const bridge = {
    adoptOrCreatePasswordUser() { throw new Error('durable user was not found after restart'); },
    adoptAuthoritativeUser(input) {
      local = { id: input.id, username: input.username, email: input.email,
        passwordHash: input.passwordHash, passwordSalt: input.passwordSalt,
        storageChatId: input.storageChatId || null, storageChatTitle: input.storageChatTitle || null };
    },
    async ensureStorage(_userId, { beforeCreate }) {
      await beforeCreate();
      const created = await createPrivateUserStorageGroup({ username: local.username, accountId: local.id });
      local.storageChatId = String(created.botApiChatId);
      local.storageChatTitle = created.title;
    },
    createSession: userId => sessions.issue({ userId }),
    async publicPayload(_userId, token) { return { token }; },
  };
  async function flushAuthority() {
    if (!local) return;
    if (local.storageChatId) await pool.query(`INSERT INTO vaults(id,user_id,telegram_chat_id,title)
      VALUES($1,$2,$3,$4) ON CONFLICT(user_id) DO NOTHING`,
    [`vault_${local.id}`, local.id, local.storageChatId, local.storageChatTitle]);
  }
  const sessions = createSessionAuthority(createPostgresSessionPort({ pool, flush: flushAuthority }));
  try {
    const coordinator = createSignupActivationCoordinator({ pool, service, getBridge: () => bridge,
      flushAuthority,
      installations: sessions.installations, staleMs: 60_000 });
    const result = await coordinator.activate({ signupId: process.env.TEST_SIGNUP_ID,
      continuationSecret: 'sc_activation_test' });
    if (result.status !== 'ACTIVE' || createAttempts !== 0) throw new Error('restart did not recover the existing Telegram group');
    process.stdout.write(JSON.stringify({ status: result.status, userId: result.user_id, createAttempts }));
  } finally {
    Module._load = originalLoad;
    await pool.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
