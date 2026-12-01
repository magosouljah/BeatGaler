'use strict';

const { bearerTokenOptionalRequest: bearerToken } = require('./auth-helpers');
const { sendSessionInvalid } = require('./session-authority');

function installLifecycleRequestGuard(ctx, runtime) {
  if (!ctx?.entries || !runtime?.api?.session?.sessionInfoFromRequest || ctx.entries.lifecycleRequestGuard) return;
  ctx.entries.lifecycleRequestGuard = { runtime };
}

function wrapLifecycleRequestGuardUse(routePathOrHandlers, handlers) {
  const { app, next, ctx } = this;
  const runtime = ctx?.entries.lifecycleRequestGuard?.runtime;
  const state = ctx?.state.get(app) || {};
  if (runtime && !state.lifecycleRequestGuardAttached) {
    ctx.state.set(app, { ...state, lifecycleRequestGuardAttached: true });
    next((req, res, proceed) => {
      // SessionSecurity runs immediately before this guard. It has already resolved and rejected presented credentials.
      // `null` means there was none, including for signed Polar deliveries. If it did not run, a Bearer proves nothing.
      if (req.beatgalerSessionSecurity === null || !bearerToken(req)) return proceed();
      if (runtime.api.session.sessionInfoFromRequest(req)) return proceed();
      return sendSessionInvalid(res);
    });
  }
  return next(routePathOrHandlers, ...handlers);
}

module.exports = { installLifecycleRequestGuard, wrapLifecycleRequestGuardUse };
