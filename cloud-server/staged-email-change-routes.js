'use strict';

function statusForEmailChangeError(error) {
  const code = String(error?.code || 'EMAIL_CHANGE_UNAVAILABLE');
  if (code === 'EMAIL_CHANGE_RESEND_COOLDOWN' || code === 'EMAIL_CHANGE_RESEND_LIMIT') return 429;
  if (code === 'SESSION_REQUIRED' || code.startsWith('REAUTH_')) return 401;
  if (code === 'EMAIL_CHANGE_CONFLICT' || code === 'EMAIL_CHANGE_STALE') return 409;
  if (code === 'EMAIL_CHANGE_DELIVERY_UNAVAILABLE' || code === 'EMAIL_CHANGE_DELIVERY_FAILED'
      || code === 'EMAIL_VERIFICATION_AUTHORITY_UNAVAILABLE' || code === 'EMAIL_CHANGE_LOCAL_COMMIT_UNAVAILABLE'
      || code === 'EMAIL_CHANGE_NOTICE_PENDING') return 503;
  return 400;
}

function publicEmailChangeError(error) {
  const code = String(error?.code || 'EMAIL_CHANGE_UNAVAILABLE');
  const safe = new Map([
    ['SESSION_REQUIRED', 'Session expired. Sign in again.'],
    ['REAUTH_REQUIRED', 'Recent reauthentication is required.'],
    ['REAUTH_SCOPE_DENIED', 'Recent reauthentication belongs to a different session.'],
    ['EMAIL_INVALID', 'Enter a valid email address.'],
    ['EMAIL_CHANGE_PROVIDER_REAUTH_REQUIRED', 'Confirm with a connected provider before adding a sign-in email.'],
    ['EMAIL_CHANGE_SAME_EMAIL', 'The new email must be different from the current email.'],
    ['EMAIL_CHANGE_CONFLICT', 'That email is already attached to another BeatGaler account.'],
    ['EMAIL_CHANGE_NOT_PENDING', 'No email change is waiting for confirmation.'],
    ['EMAIL_CHANGE_EXPIRED', 'This email-change request expired. Start again.'],
    ['EMAIL_CHANGE_INVALID', 'Email-change code is invalid or expired.'],
    ['EMAIL_CHANGE_LOCKED', 'Too many invalid email-change attempts. Start again.'],
    ['EMAIL_CHANGE_STALE', 'The account email changed while this request was pending. Start again.'],
    ['EMAIL_CHANGE_DELIVERY_UNAVAILABLE', 'Email delivery is temporarily unavailable.'],
    ['EMAIL_CHANGE_DELIVERY_FAILED', 'The verification message could not be delivered. Retry safely.'],
    ['EMAIL_CHANGE_NOTICE_PENDING', 'The previous email-change notice is still being delivered. Try again shortly.'],
    ['EMAIL_CHANGE_RESEND_COOLDOWN', 'Wait before requesting another confirmation message.'],
    ['EMAIL_CHANGE_RESEND_LIMIT', 'Confirmation message limit reached. Start again later.'],
  ]);
  return { error: safe.get(code) || 'Email change is temporarily unavailable.', code };
}

function installStagedEmailChangeRoutes(ctx, service, { express } = {}) {
  if (!ctx?.entries || !service || ctx.entries.stagedEmailChange) return;
  const entry = ctx.entries.stagedEmailChange = {};
  let routesInstalled = false;
  let routesInstalling = false;

  function fail(res, error) {
    if (Number(error?.retryAfterMs) > 0) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(Number(error.retryAfterMs) / 1000))));
    }
    return res.status(statusForEmailChangeError(error)).json(publicEmailChangeError(error));
  }

  function ensureRoutes(app) {
    if (routesInstalled || routesInstalling) return;
    routesInstalling = true;
    try {
      // Se registran con el primer app.post(), antes del express.json() global: parser propio.
      const bodyJson = express.json({ limit: '16kb' });
      app.post('/auth/email/change/start', bodyJson, (req, res, next) => {
        return service.start(req, req?.body?.email)
          .then(result => res.status(202).json(result))
          .then(undefined, error => res.headersSent ? next(error) : fail(res, error));
      });
      app.post('/auth/email/change/resend', bodyJson, (req, res, next) => {
        return service.resend(req)
          .then(result => res.status(202).json(result))
          .then(undefined, error => res.headersSent ? next(error) : fail(res, error));
      });
      app.post('/auth/email/change/confirm', bodyJson, (req, res, next) => {
        return service.confirm(req, req?.body?.token || req?.body?.code)
          .then(result => res.json(result))
          .then(undefined, error => res.headersSent ? next(error) : fail(res, error));
      });
      routesInstalled = true;
    } finally {
      routesInstalling = false;
    }
  }

  entry.post = function stagedEmailChangeRoutesPost(routePath, handlers) {
    const { app, next } = this;
    if (!routesInstalling) ensureRoutes(app);
    return next(routePath, ...handlers);
  };
}

function wrapStagedEmailChangePost(routePath, handlers) {
  const register = this.ctx?.entries.stagedEmailChange?.post;
  return register ? register.call(this, routePath, handlers) : this.next(routePath, ...handlers);
}

module.exports = {
  wrapStagedEmailChangePost,
  statusForEmailChangeError,
  publicEmailChangeError,
  installStagedEmailChangeRoutes,
};
