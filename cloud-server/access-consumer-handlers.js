'use strict';

const { currentCredential } = require('./password-kdf');
const { accountPayload } = require('./account-projection');

function createPlanMeHandler({ getUser, resolveUserPlan }) {
  return async (req, res) => {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Session expired. Sign in again.' });
    return res.json({ ok: true, plan: await resolveUserPlan(user) });
  };
}

// `vault` is what the authority returned for this request, or null.
async function accountPublicPayload(user, token, { vault, resolveUserPlan, userProvider }) {
  const plan = await resolveUserPlan(user);
  const google = userProvider(user, 'google');
  const x = userProvider(user, 'x');
  return {
    ok: true,
    token,
    user: {
      id: user.id,
      username: user.username,
      username_source: user.usernameSource || 'beatgaler',
      official_username: user.usernameSource === 'x',
      email: user.email || null,
      storage_ready: !!vault,
      has_password: user.hasPassword ?? !!currentCredential(user).passwordHash,
      mfa_enabled: user.mfaEnabled ?? !!user.mfaSecret,
      plan,
      providers: {
        google: google ? { connected: true, email: google.email || null, name: google.name || null } : { connected: false },
        x: x ? { connected: true, username: x.username || null, name: x.name || null } : { connected: false },
      },
    },
  };
}

// The P6 projection (account-projection.accountPayload) of an authority profile, with its lifecycle status: the same
// fields /auth/lifecycle/status answers, so /auth/account, the login and the OAuth link carry the complete status.
async function entryAccountPayload({ user, vault, status }, resolveUserPlan, configured = {}) {
  const plan = await resolveUserPlan(user);
  const { token: _token, ...payload } = accountPayload({ user, vault, plan, token: undefined,
    status: status === undefined ? undefined : {
      ...status,
      email_delivery_configured: Boolean(configured.deliveryConfigured),
      retention_policy_configured: Boolean(configured.retentionConfigured),
    } });
  return payload;
}

function createAccountHandler({ getUser, getVault, bearerToken, resolveUserPlan, userProvider, syncIdentity = async () => {} }) {
  return async (req, res) => {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Session expired. Sign in again.' });
    await syncIdentity(user).catch(() => false);
    return res.json(await accountPublicPayload(user, bearerToken(req), {
      vault: getVault(req), resolveUserPlan, userProvider,
    }));
  };
}

module.exports = { createPlanMeHandler, createAccountHandler, accountPublicPayload, entryAccountPayload };
