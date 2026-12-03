'use strict';

const { bearerTokenOptionalRequest: bearerToken } = require('./auth-helpers');
const { requestSession, sendSessionInvalid } = require('./session-authority');

function installLifecycleRequestGuard(ctx) {
  if (!ctx?.entries || ctx.entries.lifecycleRequestGuard) return;
  ctx.entries.lifecycleRequestGuard = true;
}

function wrapLifecycleRequestGuardUse(routePathOrHandlers, handlers) {
  const { app, next, ctx } = this;
  const installed = ctx?.entries.lifecycleRequestGuard;
  const state = ctx?.state.get(app) || {};
  if (installed && !state.lifecycleRequestGuardAttached) {
    ctx.state.set(app, { ...state, lifecycleRequestGuardAttached: true });
    next((req, res, proceed) => {
      // SessionSecurity runs immediately before this guard. It has already resolved and rejected presented credentials.
      // `null` means there was none, including for signed Polar deliveries. If it did not run, a Bearer proves nothing.
      if (req.beatgalerSessionSecurity === null || !bearerToken(req)) return proceed();
      if (requestSession(req)) return proceed();
      return sendSessionInvalid(res);
    });
  }
  return next(routePathOrHandlers, ...handlers);
}

module.exports = { installLifecycleRequestGuard, wrapLifecycleRequestGuardUse };
