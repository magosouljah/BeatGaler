'use strict';

// E5 §8 (FASE2 punto 7). El checkout admite al actor (U FOR SHARE + sesión viva) en el cliente externo antes de pedir
// nada a Polar y otra vez antes de entregar la URL. Doble scriptado: cada admisión responde según `admissions`.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPersistentCheckoutService } = require('../billing-checkout-persistent');
const { createCheckoutHandlers } = require('../billing-web-checkout-route');

const HASH = 'a'.repeat(64);

function harness({ admissions = [true, true], emails = ['a@example.test', 'a@example.test'] } = {}) {
  const calls = { polar: [], sql: [] };
  const plan = [...admissions];
  const mails = [...emails];
  const client = {
    async query(sql, values = []) {
      calls.sql.push(sql);
      if (sql.includes('FOR SHARE')) return { rowCount: 1, rows: [{ id: values[0] }] };
      if (sql.includes('FROM auth_sessions s JOIN users u')) {
        return plan.shift() ? { rowCount: 1, rows: [{ email: mails.shift() }] } : { rowCount: 0, rows: [] };
      }
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (sql.includes("SET state='OPEN'")) {
        return { rowCount: 1, rows: [{ request_id: 'request-123', state: 'OPEN', offer_id: 'paid', provider_checkout_id: 'co_1',
          checkout_url: 'https://sandbox.polar.sh/checkout/1', provider: 'polar', provider_environment: 'sandbox' }] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const pool = { connect: async () => client, query: (...args) => client.query(...args) };
  const service = createPersistentCheckoutService({ pool, externalWaitPool: pool,
    allowedCallbackOrigins: ['https://app.example.test'],
    adapter: { provider: 'polar', environment: 'sandbox', getCheckoutOffer: id => ({ id }),
      async createCheckout(input) { calls.polar.push(input); return { id: 'co_1', url: 'https://sandbox.polar.sh/checkout/1' }; } } });
  const input = { actor: { userId: 'usr_a', sessionHash: HASH }, request: { offerId: 'paid', requestId: 'request-123' },
    successUrl: 'https://app.example.test/ok', returnUrl: 'https://app.example.test/back' };
  return { service, calls, input };
}

test('admitido dos veces: Polar recibe el email de PostgreSQL y la URL sale', async () => {
  const { service, calls, input } = harness();
  const result = await service.createSession(input);
  assert.equal(result.url, 'https://sandbox.polar.sh/checkout/1');
  assert.deepEqual(calls.polar.map(call => [call.userId, call.email]), [['usr_a', 'a@example.test']]);
  assert.equal(calls.sql.filter(sql => sql.includes('FOR SHARE')).length, 2);
});

test('sesión revocada antes de Polar: SESSION_INVALID y 0 llamadas a Polar', async () => {
  const { service, calls, input } = harness({ admissions: [false] });
  await assert.rejects(service.createSession(input), { code: 'SESSION_INVALID' });
  assert.equal(calls.polar.length, 0);
  assert.ok(!calls.sql.some(sql => sql.includes('INSERT INTO billing_checkout_requests')));
});

test('sesión revocada tras Polar o email cambiado: la URL no se entrega', async () => {
  for (const options of [{ admissions: [true, false] }, { emails: ['a@example.test', 'b@example.test'] }]) {
    const { service, calls, input } = harness(options);
    const error = await service.createSession(input).catch(caught => caught);
    assert.ok(['SESSION_INVALID', 'BILLING_CHECKOUT_REQUEST_CONFLICT'].includes(error.code), error.code);
    assert.doesNotMatch(JSON.stringify(error.details ?? {}), /polar\.sh/);
    assert.equal(calls.polar.length, 1);
  }
});

test('la ruta exige el actor de la sesión y traduce SESSION_INVALID a 401 sin URL', async () => {
  const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } });
  const body = { offerId: 'paid', requestId: 'request-123' };
  assert.throws(() => createCheckoutHandlers({ getUser: () => null, currentCheckout: () => null }), /actor/);
  for (const getActor of [() => null, () => ({ userId: 'usr_b', sessionHash: HASH })]) {
    const res = response();
    await createCheckoutHandlers({ getUser: () => ({ id: 'usr_a' }), getActor, currentCheckout: () => assert.fail('no service') })
      .create({ body }, res);
    assert.equal(res.statusCode, 401);
  }
  const { service } = harness({ admissions: [true, false] });
  const res = response();
  await createCheckoutHandlers({ getUser: () => ({ id: 'usr_a' }), getActor: () => ({ userId: 'usr_a', sessionHash: HASH }),
    currentCheckout: () => ({ service, callbackUrls: { successUrl: 'https://app.example.test/ok',
      returnUrl: 'https://app.example.test/back' } }) }).create({ body }, res);
  assert.equal(res.statusCode, 401);
  assert.doesNotMatch(JSON.stringify(res.body), /polar\.sh/);
});
