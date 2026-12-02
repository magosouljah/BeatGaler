'use strict';

const { requiredEnv } = require('./runtime-env');
const { publicRegistrationOpen } = require('./auth-public-registration-hardening');
const { MAX_NEW_INSTALLATION_ID_LENGTH, isStorableText } = require('./postgres-storable');
const SIGNUP_COOKIE = '__Host-beatgaler_signup';

function webSignupRequest(req) {
  return String(req?.headers?.['x-beatgaler-client'] || '').toLowerCase() === 'web';
}

function appendCookie(res, value) {
  const previous = res.getHeader?.('Set-Cookie');
  const values = previous == null ? [] : Array.isArray(previous) ? previous : [previous];
  res.setHeader('Set-Cookie', [...values, value]);
}

function signupCookie(req) {
  if (!webSignupRequest(req)) return null;
  const part = String(req?.headers?.cookie || '').split(';').map(value => value.trim())
    .find(value => value.startsWith(`${SIGNUP_COOKIE}=`));
  if (!part) return null;
  let raw;
  try { raw = decodeURIComponent(part.slice(SIGNUP_COOKIE.length + 1)); }
  catch { return null; }
  const separator = raw.indexOf('.');
  if (separator < 1) return null;
  return { signupId: raw.slice(0, separator), continuationSecret: raw.slice(separator + 1) };
}

function signupInput(req) {
  if (webSignupRequest(req)) return signupCookie(req) || { signupId: '', continuationSecret: '' };
  return {
    signupId: String(req?.body?.signup_id || ''),
    continuationSecret: String(req?.body?.continuation_secret || ''),
  };
}

function setSignupCookie(res, result) {
  const expires = new Date(result.expires_at).getTime();
  const seconds = Number.isFinite(expires)
    ? Math.max(60, Math.min(86_400, Math.ceil((expires - Date.now()) / 1000)))
    : 86_400;
  const value = encodeURIComponent(`${result.signup_id}.${result.continuation_secret}`);
  appendCookie(res, `${SIGNUP_COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`);
}

function clearSignupCookie(res) {
  appendCookie(res, `${SIGNUP_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
}

function statusForError(error) {
  const code = String(error?.code || '');
  if (code === 'SIGNUP_RESEND_COOLDOWN' || code === 'SIGNUP_RESEND_LIMIT' || code === 'SIGNUP_CHALLENGE_LOCKED') return 429;
  if (code === 'EMAIL_INVALID' || code === 'USERNAME_BASE_INVALID' || code === 'PASSWORD_POLICY'
    || code === 'SIGNUP_CONTINUATION_INVALID' || code === 'SIGNUP_CHALLENGE_INVALID' || code === 'SIGNUP_CODE_FORMAT_INVALID'
    || code === 'SIGNUP_CHALLENGE_EXPIRED' || code === 'SIGNUP_NOT_ACTIVE' || code === 'SIGNUP_RESEND_NOT_ALLOWED'
    || code === 'INSTALLATION_REQUIRED' || code === 'INSTALLATION_ID_INVALID' || code === 'INSTALLATION_INVALID') return 400;
  if (code === 'INSTALLATION_CONFLICT' || code === 'INSTALLATION_CLAIM_BUSY'
    || code === 'ACCOUNT_ACTIVATION_PENDING' || code === 'SIGNUP_ACTIVATION_PENDING' || code === 'SIGNUP_NOT_VERIFIED'
    || code === 'EMAIL_CONFLICT_DURING_ACTIVATION' || code === 'AUTH_BRIDGE_EMAIL_CONFLICT') return 409;
  if (code === 'SIGNUP_EXPIRED') return 410;
  return 503;
}

function setRetryAfter(res, error) {
  if (Number(error?.retryAfterMs) > 0) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(Number(error.retryAfterMs) / 1000))));
}

function publicError(error) {
  const code = String(error?.code || 'SIGNUP_UNAVAILABLE');
  const safeMessages = new Map([
    ['EMAIL_INVALID', 'Enter a valid email address.'],
    ['USERNAME_BASE_INVALID', 'Username must be 3-20 lowercase letters, digits, dots or underscores.'],
    ['PASSWORD_POLICY', 'Password must be between 8 and 200 characters.'],
    ['SIGNUP_CONTINUATION_INVALID', 'This signup session is no longer valid. Start again.'],
    ['SIGNUP_CHALLENGE_INVALID', 'That verification code is not valid.'],
    ['SIGNUP_CODE_FORMAT_INVALID', 'Enter the six-digit code from the newest email. Refresh this page if it is already filled in.'],
    ['SIGNUP_CHALLENGE_EXPIRED', 'That verification challenge expired. Request a new code.'],
    ['SIGNUP_CHALLENGE_LOCKED', 'Too many verification attempts. Request a new code later.'],
    ['SIGNUP_RESEND_COOLDOWN', 'Please wait before requesting another verification email.'],
    ['SIGNUP_RESEND_LIMIT', 'Verification email limit reached. Try again later.'],
    ['SIGNUP_RESEND_NOT_ALLOWED', 'A verification email cannot be resent in the current signup state.'],
    ['SIGNUP_EXPIRED', 'This signup expired. Start again.'],
    ['SIGNUP_NOT_ACTIVE', 'This signup is no longer active.'],
    ['INSTALLATION_REQUIRED', 'A BeatGaler installation id is required to finish signup.'],
    ['INSTALLATION_INVALID', 'installationId is invalid.'],
    ['INSTALLATION_CONFLICT', 'This BeatGaler installation already belongs to another account.'],
    ['INSTALLATION_CLAIM_BUSY', 'This BeatGaler installation is already being claimed. Try again.'],
    ['ACCOUNT_ACTIVATION_PENDING', 'Account setup is still being completed.'],
    ['SIGNUP_ACTIVATION_PENDING', 'Account setup is still being completed.'],
  ]);
  return { error: safeMessages.get(code) || 'Account creation is temporarily unavailable.', code };
}

function installPendingSignupBoundary(ctx, {
  express,
  service = null,
  env = requiredEnv(),
  activation = null,
} = {}) {
  if (!ctx?.entries) return null;
  if (ctx.entries.pendingSignupBoundary) return ctx.entries.pendingSignupBoundary.runtime || null;
  const entry = ctx.entries.pendingSignupBoundary = {};
  let routesInstalled = false;
  let routesInstalling = false;

  function runtimeReady(res) {
    if (service) return true;
    res.status(503).json({ error: 'Account creation is temporarily unavailable.', code: 'PENDING_SIGNUP_RUNTIME_UNAVAILABLE' });
    return false;
  }

  function registrationAllowed(res) {
    if (publicRegistrationOpen(env)) return true;
    res.status(503).json({ error: 'Public registration is temporarily unavailable.', code: 'PUBLIC_REGISTRATION_CLOSED' });
    return false;
  }

  async function passwordLoginGate(req, res, next) {
    if (!service?.loginGate) return next();
    try {
      const gate = await service.loginGate(req?.body?.email ?? req?.body?.identifier ?? req?.body?.username);
      if (!gate?.blocked) return next();
      return res.status(409).json({
        error: 'Account activation is still finishing. Try again shortly.',
        code: 'ACCOUNT_ACTIVATION_PENDING',
        activation_status: gate.status,
      });
    } catch (error) {
      console.error('[auth] activation login gate failed:', error?.message || String(error));
      return res.status(503).json({ error: 'Authentication service is temporarily unavailable.', code: 'AUTH_ACTIVATION_GATE_UNAVAILABLE' });
    }
  }

  async function register(req, res) {
    if (!registrationAllowed(res) || !runtimeReady(res)) return;
    // C1: the limits already counted this request. An email that is not text would be turned into some other text.
    if (typeof req?.body?.email !== 'string') return res.status(400).json(publicError({ code: 'EMAIL_INVALID' }));
    try {
      const installationId = req?.body?.beatgalerUserId ?? req?.body?.installationId ?? req?.body?.installation_id ?? null;
      // X140: activation could not link it, after creating the account.
      if (installationId != null && (!isStorableText(installationId) || String(installationId).trim().length > MAX_NEW_INSTALLATION_ID_LENGTH)) {
        throw Object.assign(new Error('Installation id is too long.'), { code: 'INSTALLATION_INVALID' });
      }
      // Hallazgo 9: the email, name and password are checked before anything looks the email up, so an invalid request
      // gets the same 400 whether an account has that email or not.
      const usernameBase = req?.body?.username_base ?? req?.body?.usernameBase ?? req?.body?.username;
      // Loaded here: pending-signup-runtime requires auth-durable-abuse-controls, which requires this module.
      const { normalizeBase, normalizeEmail, requirePassword, validBase, validEmail } = require('./pending-signup-runtime');
      if (!validEmail(normalizeEmail(req.body.email))) throw Object.assign(new Error('Valid email is required.'), { code: 'EMAIL_INVALID' });
      if (!validBase(normalizeBase(usernameBase))) throw Object.assign(new Error('Invalid username base.'), { code: 'USERNAME_BASE_INVALID' });
      requirePassword(req?.body?.password);
      const result = await service.begin({
        email: req?.body?.email,
        usernameBase,
        password: req?.body?.password,
        installationId,
        // Its limit counted this start in the quota of messages per email (auth-durable-abuse-controls.js).
        replaceAllowed: req.beatgalerEmailQuotaUsedUp !== true,
      });
      if (!result.created) {
        return res.status(202).json({
          ok: true,
          signup_pending: true,
          status: 'CHECK_EMAIL',
          message: 'If this address can be used, verification instructions will be sent.',
        });
      }
      if (webSignupRequest(req)) setSignupCookie(res, result);
      return res.status(202).json({
        ok: true,
        signup_pending: true,
        signup_id: result.signup_id,
        ...(result.recovered ? { recovered: true } : {}),
        ...(!webSignupRequest(req) ? { continuation_secret: result.continuation_secret } : {}),
        status: result.status,
        expires_at: result.expires_at,
        challenge_expires_at: result.challenge_expires_at,
      });
    } catch (error) {
      if (String(error?.code || '') === 'EMAIL_CONFLICT') {
        return res.status(202).json({
          ok: true,
          signup_pending: true,
          status: 'CHECK_EMAIL',
          message: 'If this address can be used, verification instructions will be sent.',
        });
      }
      setRetryAfter(res, error);
      return res.status(statusForError(error)).json(publicError(error));
    }
  }

  async function verify(req, res) {
    if (!runtimeReady(res)) return;
    try {
      const { signupId, continuationSecret } = signupInput(req);
      const result = await service.verify({
        signupId,
        continuationSecret,
        challenge: req?.body?.code ?? req?.body?.challenge,
      });
      let activationResult = null;
      if (result?.verified && typeof activation === 'function') {
        activationResult = await activation({ signupId, continuationSecret });
      }
      const status = activationResult?.status || result?.status || 'VERIFIED';
      if (status === 'ACTIVE' && webSignupRequest(req)) clearSignupCookie(res);
      return res.status(status === 'ACTIVE' ? 200 : 202).json({
        ok: true,
        signup_pending: status !== 'ACTIVE',
        ...result,
        ...(activationResult && typeof activationResult === 'object' ? activationResult : {}),
        ...(activationResult?.account && typeof activationResult.account === 'object' ? activationResult.account : {}),
      });
    } catch (error) {
      setRetryAfter(res, error);
      return res.status(statusForError(error)).json(publicError(error));
    }
  }

  async function resend(req, res) {
    if (!runtimeReady(res)) return;
    try {
      const result = await service.resend(signupInput(req));
      return res.status(202).json({ ok: true, signup_pending: true, ...result });
    } catch (error) {
      setRetryAfter(res, error);
      return res.status(statusForError(error)).json(publicError(error));
    }
  }

  async function signupStatus(req, res) {
    if (!runtimeReady(res)) return;
    try {
      const { signupId, continuationSecret } = signupInput(req);
      const result = await service.status({ signupId, continuationSecret });
      if (!result) return res.status(404).json({ error: 'Signup session was not found.', code: 'SIGNUP_NOT_FOUND' });
      // The coordinator decides whether an in-progress claim is still fresh or
      // stale enough to recover. Polling must reach it after a process crash.
      // Without proof of the mailbox, the answer keeps the verification screen, where a new code can be requested.
      const retryable = result.verified && ['VERIFIED', 'RETRYABLE', 'ACTIVATING', 'PROVISIONING'].includes(result.status);
      const activationResult = retryable && typeof activation === 'function'
        ? await activation({ signupId, continuationSecret })
        : null;
      const status = activationResult?.status || result.status;
      if (status === 'ACTIVE' && webSignupRequest(req)) clearSignupCookie(res);
      return res.json({
        ok: true,
        signup_pending: status !== 'ACTIVE',
        ...result,
        ...(activationResult && typeof activationResult === 'object' ? activationResult : {}),
        ...(activationResult?.account && typeof activationResult.account === 'object' ? activationResult.account : {}),
      });
    } catch (error) {
      setRetryAfter(res, error);
      return res.status(statusForError(error)).json(publicError(error));
    }
  }

  function ensureRoutes(app) {
    if (routesInstalled || routesInstalling) return;
    routesInstalling = true;
    try {
      // These routes are installed by the first app.post(), which can run
      // before server-core installs its app-wide express.json() middleware.
      // Parse their bodies on the routes so the verification code reaches the
      // runtime regardless of that registration order.
      const parseSignupJson = express.json({ limit: '256kb' });
      // X139: only the body errors this parser reports get the signup answer. Any other error, with or without a type,
      // belongs to the app's error handler.
      const bodyErrors = new WeakSet();
      const signupJson = (req, res, next) => parseSignupJson(req, res, error => {
        if (error?.status >= 400 && error.status < 500) bodyErrors.add(error);
        next(error);
      });
      const signupJsonError = (error, _req, res, next) => (bodyErrors.has(error)
        ? res.status(error.type === 'entity.too.large' ? 413 : 400).json({ code: 'SIGNUP_BODY_INVALID', error: 'Signup request body is invalid.' })
        : next(error));
      app.post('/auth/signup/verify', signupJson, (req, res) => verify(req, res), signupJsonError);
      app.post('/auth/signup/resend', signupJson, (req, res) => resend(req, res), signupJsonError);
      app.post('/auth/signup/status', signupJson, (req, res) => signupStatus(req, res), signupJsonError);
      routesInstalled = true;
    } finally {
      routesInstalling = false;
    }
  }

  const runtimeApi = {
  };
  entry.runtime = runtimeApi;

  entry.post = function pendingSignupPost(routePath, handlers) {
    const { app, next } = this;
    if (!routesInstalling) ensureRoutes(app);
    const pathName = String(routePath || '');
    const lastHandler = [...handlers].reverse().find(handler => typeof handler === 'function') || null;

    if (pathName === '/auth/register') {
      // El alta pendiente ocupa siempre el lugar del último handler (el stub 503
      // de server-core): los guardas externos (antiabuso, contención) van antes.
      const chain = handlers.slice();
      chain[chain.lastIndexOf(lastHandler)] = (req, res) => register(req, res);
      return next(routePath, ...chain);
    }
    if (pathName === '/auth/login' && service?.loginGate) {
      return next(routePath, (req, res, next) => passwordLoginGate(req, res, next), ...handlers);
    }
    return next(routePath, ...handlers);
  };

  return runtimeApi;
}

function wrapPendingSignupPost(routePath, handlers) {
  const register = this.ctx?.entries.pendingSignupBoundary?.post;
  return register ? register.call(this, routePath, handlers) : this.next(routePath, ...handlers);
}

module.exports = {
  wrapPendingSignupPost,
  signupInput,
  statusForError,
  publicError,
  installPendingSignupBoundary,
};
