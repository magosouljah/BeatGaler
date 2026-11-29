'use strict';

const assert = require('assert');
const { createDirectFixture } = require('./helpers/direct-control-fixture.cjs');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { after, test: nodeTest } = require('node:test');

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
    return true;
  } catch (error) {
    console.error(`  FAIL ${name}`);
    throw error;
  }
}

function withFakeTelegram(fn) {
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'telegram') return { TelegramClient: class {}, Api: {} };
    if (request === 'telegram/sessions') return { StringSession: class {} };
    if (request === 'telegram/client/uploads') return { CustomFile: class {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  try { return fn(); }
  finally { Module._load = originalLoad; }
}

let passed = 0;

const plans = require('../plans.js');
passed += test('unknown plan id cannot become an entitlement escalation', () => {
  const user = { planState: { basePlanId: 'admin_ultra', grants: [] } };
  const state = plans.publicPlanState(user, 1_000_000);
  assert.equal(state.effective_plan_id, 'free');
  assert.equal(state.entitlements.upload_project, false);
}) ? 1 : 0;

passed += test('new account starts Free without an automatic welcome grant', () => {
  const user = {};
  plans.ensurePlanState(user, { newAccount: true, now: 1_000_000 });
  const state = plans.publicPlanState(user, 1_000_001);
  assert.equal(state.base_plan_id, 'free');
  assert.equal(state.effective_plan_id, 'free');
  assert.equal(state.access_source, 'base_plan');
  assert.deepEqual(user.planState.grants, []);
}) ? 1 : 0;

passed += test('expired temporary grant cannot override base plan', () => {
  const user = { planState: { basePlanId: 'free', grants: [{ planId: 'highest_paid', source: 'test', startsAt: 1, expiresAt: 100 }] } };
  assert.equal(plans.publicPlanState(user, 101).effective_plan_id, 'free');
}) ? 1 : 0;

passed += test('lower temporary grant cannot downgrade a higher base plan', () => {
  const user = { planState: { basePlanId: 'highest_paid', grants: [{ planId: 'paid_entry', source: 'test', startsAt: 1, expiresAt: 9999 }] } };
  assert.equal(plans.publicPlanState(user, 100).effective_plan_id, 'highest_paid');
}) ? 1 : 0;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-direct-unit-'));
const poolFile = path.join(tmp, 'pool-fixture.json');
const stateFile = path.join(tmp, 'transport-pool-state.json');
fs.writeFileSync(poolFile, JSON.stringify({ bots: [
  { id: 'Bot01', token: 'fake-1' },
  { id: 'Bot02', token: 'fake-2' },
  { id: 'Bot03', token: 'fake-3' },
] }));
process.env.TRANSPORT_BOTS_FILE = poolFile;
process.env.TRANSPORT_POOL_STATE = stateFile;
process.env.DIRECT_DIAGNOSTICS_DIR = path.join(tmp, 'diag');
process.env.BEATGALER_DIRECT_TRANSPORT = 'false';
process.env.DIRECT_TOKEN_ROTATION_ENABLED = 'false';
process.env.DIRECT_HEARTBEAT_INTERVAL_MS = '60000';
process.env.DIRECT_HEARTBEAT_TIMEOUT_MS = '300000';

const direct = withFakeTelegram(createDirectFixture);
const { prepareAssignedLease } = require('./helpers/prepare-assigned-lease.cjs');
function prepare(botId, installationId, chatId) {
  return prepareAssignedLease({ poolState: direct.poolState, status: direct.poolStatus(), transportBotId: botId, installationId, chatId });
}
const pool = [
  { id: 'Bot01', token: 'fake-1' },
  { id: 'Bot02', token: 'fake-2' },
  { id: 'Bot03', token: 'fake-3' },
];

nodeTest('Direct defaults keep token rotation disabled during normal sessions', async (t) => {
  const env = process.env;
  process.env = { ...env, BEATGALER_DIRECT_TRANSPORT: 'true', TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: 'fake-api-hash' };
  t.after(() => { process.env = env; });
  const control = createDirectFixture();
  fs.writeFileSync(stateFile, JSON.stringify({ bots: { Bot01: { rotation_pending: true } } }));
  await control.sweep();
  const bot = control.poolStatus().bots.find(bot => bot.id === 'Bot01');
  assert.equal(bot.quarantined, false);
  assert.equal(bot.rotation_pending, false);
});

passed += test('Direct heartbeat contract remains 60 seconds / 5 minutes', () => {
  const status = direct.poolStatus();
  assert.equal(status.heartbeat_interval_ms, 60_000);
  assert.equal(status.heartbeat_timeout_ms, 300_000);
}) ? 1 : 0;

passed += test('repeated sessions use only the explicitly assigned bot', () => {
  fs.rmSync(stateFile, { force: true });
  for (let i = 0; i < 6; i += 1) {
    const result = prepare('Bot02', `install-${i}`, `vault-${i}`);
    assert.equal(result.lease.bot_id, 'Bot02');
  }
  assert.equal(direct.poolStatus().bots.find(bot => bot.id === 'Bot02').active_vaults, 6);
}) ? 1 : 0;

passed += test('assigned bot wins despite higher active load and stale FIFO order', () => {
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 4,
    queue: ['Bot01', 'Bot02', 'Bot03'],
    bots: {},
    leases: {
      existing1: { session_id:'existing1', bot_id:'Bot01', installation_id:'a', chat_id:'a', generation:1, credential_version:1, status:'ACTIVE', started_at:new Date().toISOString(), last_heartbeat_at:new Date().toISOString() },
      existing2: { session_id:'existing2', bot_id:'Bot01', installation_id:'b', chat_id:'b', generation:2, credential_version:1, status:'ACTIVE', started_at:new Date().toISOString(), last_heartbeat_at:new Date().toISOString() },
      existing3: { session_id:'existing3', bot_id:'Bot02', installation_id:'c', chat_id:'c', generation:1, credential_version:1, status:'ACTIVE', started_at:new Date().toISOString(), last_heartbeat_at:new Date().toISOString() },
    }, operations:{}, metrics:{}, rotation:{}
  }));
  const result = prepare('Bot01', 'new', 'new');
  assert.equal(result.lease.bot_id, 'Bot01');
  assert.equal(direct.poolStatus().bots.find(bot => bot.id === 'Bot01').active_vaults, 3);
}) ? 1 : 0;

passed += test('quarantined and rotating assigned bots fail without fallback', () => {
  fs.writeFileSync(stateFile, JSON.stringify({
    version:4, queue:['Bot01','Bot02','Bot03'],
    bots:{ Bot01:{quarantined:true}, Bot02:{rotation_pending:true}, Bot03:{} },
    leases:{}, operations:{}, metrics:{}, rotation:{}
  }));
  assert.throws(() => prepare('Bot01', 'blocked1', 'vault1'), { code: 'TRANSPORT_ASSIGNMENT_BOT_QUARANTINED' });
  assert.throws(() => prepare('Bot02', 'blocked2', 'vault2'), { code: 'TRANSPORT_ASSIGNMENT_BOT_ROTATING' });
  assert.equal(Object.keys(direct.poolState.stateSnapshot(pool).leases).length, 0);
  assert.equal(prepare('Bot03', 'new2', 'new2').lease.bot_id, 'Bot03');
}) ? 1 : 0;

passed += test('pool state drops obsolete FIFO while preserving configured bots', () => {
  fs.writeFileSync(stateFile, JSON.stringify({ version:4, queue:['Bot01','Bot01','unknown'], bots:{}, leases:{}, operations:{}, metrics:{}, rotation:{} }));
  const state = direct.poolState.stateSnapshot(pool);
  assert.equal(state.queue, undefined);
  assert.deepEqual(Object.keys(state.bots).sort(), ['Bot01','Bot02','Bot03']);
  assert.deepEqual(direct.poolStatus().queue, []);
}) ? 1 : 0;

const { createGuardContext, mountAccountRouteGuards } = require('../account-route-guards');
const { installProductiveTempAuthBoundary, stripPermanentSecrets, transformSession } = require('../productive-temp-auth-boundary.js');

passed += test('productive transport boundary strips permanent credentials before client response', () => {
  const safe = stripPermanentSecrets({
    ok: true,
    mode: 'telegram-direct-botapi-local',
    session_id: 'session-1',
    transport_id: 'Bot01',
    chat_id: '-100123',
    generation: 7,
    credential_version: 3,
    bot_token: '123456:must-never-reach-client',
    telegram_api_id: 12345,
    telegram_api_hash: 'REDACTED_TELEGRAM_API_HASH',
    credential_envelope: { ciphertext: 'legacy-secret-wrapper' },
  });

  assert.equal(safe.bot_token, undefined);
  assert.equal(safe.telegram_api_id, undefined);
  assert.equal(safe.telegram_api_hash, undefined);
  assert.equal(safe.credential_envelope, undefined);
  assert.equal(safe.session_id, 'session-1');
  assert.equal(safe.transport_id, 'Bot01');
  assert.equal(safe.chat_id, '-100123');
  assert.equal(safe.generation, 7);
  assert.equal(safe.credential_version, 3);
}) ? 1 : 0;

nodeTest('temporary-auth boundary declares its mode and never returns permanent secrets', async () => {
  const permanent = {
    ok: true,
    session_id: 'session-1',
    bot_token: 'fixture-bot-token',
    telegram_api_id: 123,
    telegram_api_hash: 'fixture-api-hash',
    credential_envelope: { ciphertext: 'fixture-envelope' },
    permanent_auth_key: 'fixture-permanent-key',
  };
  const state = { dcId: 2, apiId: 123, authorizedBotId: 'bot-1' };
  const seen = [];
  const deps = {
    authorizePermanent: async session => { seen.push(session); return state; },
    buildBindingEnvelope: async () => ({ encrypted_message: 'fixture-binding' }),
  };
  const withoutKey = await transformSession(permanent, null, deps);
  const withKey = await transformSession(permanent, { expiresAt: 99 }, deps);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], permanent);
  assert.equal(withoutKey.mode, 'galer-direct-temp-mtproto');
  assert.equal(withoutKey.temp_auth_required, true);
  assert.equal(withKey.mode, 'galer-direct-temp-mtproto');
  assert.equal(withKey.temp_auth_required, false);
  assert.deepEqual(withKey.temp_auth.binding, { encrypted_message: 'fixture-binding' });
  for (const out of [withoutKey, withKey]) {
    const wire = JSON.stringify(out);
    for (const secret of ['fixture-bot-token', 'fixture-api-hash', 'fixture-envelope', 'fixture-permanent-key']) {
      assert(!wire.includes(secret), secret);
    }
    assert.equal(out.bot_token, undefined);
    assert.equal(out.telegram_api_hash, undefined);
    assert.equal(out.session_id, 'session-1');
  }
  const failed = await transformSession({ ...permanent, ok: false }, null, deps);
  assert.equal(failed.mode, undefined);
  assert.equal(failed.bot_token, undefined);
});

nodeTest('registered transport routes sanitize responses before sending them', async () => {
  const routes = new Map();
  const application = { post(route, ...handlers) { routes.set(route, handlers); } };
  const guardContext = createGuardContext();
  installProductiveTempAuthBoundary(guardContext);
  const app = Object.create(application);
  mountAccountRouteGuards(app, undefined, guardContext);

  const permanent = {
    bot_token: 'fixture-bot-token',
    telegram_api_id: 123,
    telegram_api_hash: 'fixture-api-hash',
    credential_envelope: { ciphertext: 'fixture-envelope' },
  };
  const denied = { ok: false, error: 'denied' };
  const refresh = { ok: true, session_id: 'session-1' };
  const retry = { ...refresh, refresh_required: true, temp_auth_required: true };
  const cases = [
    ['/transport/session/start', { ...denied, ...permanent }, denied],
    ['/transport/session/heartbeat', { ...refresh, ...permanent, credential_refresh: permanent }, retry],
    ['/transport/operation/begin', { ...refresh, ...permanent, credential_refresh: permanent }, retry],
  ];
  for (const [route, body, expected] of cases) {
    app.post(route, (_req, res) => res.json(body));
    const actual = await new Promise(resolve => {
      const req = { path: route, body: {} };
      const res = { json: resolve };
      const handlers = routes.get(route).values();
      const next = () => handlers.next().value(req, res, next);
      next();
    });
    assert.deepEqual(actual, expected, route);
  }
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));
console.log(`PASS cloud/direct synchronous checks: ${passed}/10`);
