'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { asyncRoute, createAccountRequestAdapter } = require('../account-request-adapter');
const { pgText } = require('../identity-input');

test('route phases use only their own inputs and publish a phase atomically', async () => {
  const text = field => value => pgText(value, { max: 16, field });
  const rejected = [];
  const { phaseA, phaseB } = createAccountRequestAdapter({
    early: {
      sid: { read: req => req.cookies.sid, decode: text('sid') },
      provider: { read: req => req.params.provider, decode: text('provider') },
      q: { read: req => req.query.q, decode: text('q') },
      origin: { read: req => req.headers.origin, decode: text('origin') },
    },
    body: {
      email: { read: req => req.body.email, decode: text('email') },
      password: { read: req => req.body.password, decode: text('password') },
    },
    reject: (req, res, error) => rejected.push(error.field),
  });
  let passed = 0;
  const next = error => { assert.ifError(error); passed++; };
  const req = { cookies: { sid: 's' }, params: { provider: 'x' }, query: { q: 'q' }, headers: { origin: 'o' } };
  await phaseA(req, {}, next);
  const early = req.accountInput;
  assert.deepEqual(early, { sid: 's', provider: 'x', q: 'q', origin: 'o' });
  req.body = { email: 'a@x.test', password: 'bad\0' };
  await phaseB(req, {}, next);
  assert.equal(req.accountInput, early);
  assert.deepEqual(rejected, ['password']);
  req.body.password = 'good';
  await phaseB(req, {}, next);
  assert.deepEqual(req.accountInput, { ...early, email: 'a@x.test', password: 'good' });
  await phaseA({ ...req, cookies: { sid: decodeURIComponent('%00') } }, {}, next);
  assert.deepEqual(rejected, ['password', 'sid']);
  assert.equal(passed, 2);
});

test('asyncRoute returns the promise and waits for successful completion', async () => {
  const req = {};
  const res = {};
  const next = () => assert.fail('unexpected next');
  const { promise, resolve } = Promise.withResolvers();
  const pending = asyncRoute((request, response) => {
    assert.equal(request, req);
    assert.equal(response, res);
    return promise;
  })(req, res, next);
  assert.ok(pending instanceof Promise, 'route must return a promise');
  resolve('result');
  assert.equal(await pending, 'result');
});

const failure = new Error('test failure: private data');
const syncFailure = () => { throw failure; };
const asyncFailure = async () => {
  await Promise.resolve();
  throw failure;
};

for (const [kind, fail] of [['sync', syncFailure], ['async', asyncFailure]]) {
  test(`asyncRoute forwards a failure before next (${kind})`, async () => {
    const calls = [];
    await asyncRoute(fail)({}, {}, error => calls.push(error));
    assert.deepEqual(calls, [failure], 'next must receive the original failure once');
  });

  test(`asyncRoute logs a failure after next (${kind})`, async t => {
    const log = t.mock.method(console, 'error', () => {});
    const calls = [];
    await asyncRoute((_req, _res, next) => {
      next();
      return fail();
    })({}, {}, error => calls.push(error));
    assert.deepEqual(calls, [undefined], 'next must not receive a second call');
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [['ACCOUNT_ROUTE_ERROR_AFTER_NEXT']], 'late failure must log only the stable code');
  });

  for (const closed of [false, true]) {
    test(`asyncRoute forwards a send failure (${kind}, socket closed=${closed})`, async t => {
      const res = { socket: { destroyed: closed }, send: t.mock.fn(fail), end: t.mock.fn() };
      const calls = [];
      await asyncRoute((_req, response) => response.send('success'))({}, res, error => calls.push(error));
      assert.deepEqual(calls, [failure]);
      assert.equal(res.send.mock.callCount(), 1);
      assert.equal(res.end.mock.callCount(), 0);
    });
  }
}

test('asyncRoute logs a send failure after next with headers sent and the socket closed', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const res = { headersSent: true, socket: { destroyed: true }, send: t.mock.fn(asyncFailure), end: t.mock.fn() };
  const calls = [];
  await asyncRoute(async (_req, response, next) => {
    next(failure);
    await response.send('success');
  })({}, res, error => calls.push(error));
  assert.deepEqual(calls, [failure]);
  assert.equal(res.send.mock.callCount(), 1);
  assert.equal(res.end.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['ACCOUNT_ROUTE_ERROR_AFTER_NEXT']]);
});

test('asyncRoute suppresses an explicit second next and logs its error', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const calls = [];
  await asyncRoute((_req, _res, next) => {
    next('route');
    next();
    next(failure);
  })({}, {}, error => calls.push(error));
  assert.deepEqual(calls, ['route'], 'next must not receive a second call');
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['ACCOUNT_ROUTE_ERROR_AFTER_NEXT']]);
});

test('asyncRoute delivers falsy rejections and reserved routing values as errors', async () => {
  for (const value of [undefined, null, false, 0, '', 'route', 'router']) {
    const calls = [];
    await asyncRoute(() => Promise.reject(value))({}, {}, error => calls.push(error));
    assert.equal(calls.length, 1);
    assert.ok(calls[0] instanceof Error, 'rejection must reach the error handler');
    assert.equal(calls[0].cause, value);
  }
});
