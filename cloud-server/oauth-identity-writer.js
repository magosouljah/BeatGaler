"use strict";

const crypto = require("node:crypto");
const { createIdentityClaim } = require("./identity-claims");

const MAX_USERNAME_ATTEMPTS = 20;

function createOAuthIdentityWriter({
  withIdentityClaim = createIdentityClaim({}), sessions, beatGalerUsers, beatGalerUsersById,
  normalizeEmail, findUserByProvider, uniqueUsername, normalizeBeatGalerUsername, ensurePlanState, setUserUsername,
  saveIdentity, LINK_SESSION_INVALID,
}) {
  return async function saveOAuthIdentity(flow, provider, identity, tokenBody) {
    return withIdentityClaim(async claim => {
      let user;
      const normalizedEmail = provider === "google" && identity.email ? normalizeEmail(identity.email) : null;
      if (flow.linkUserId) {
        user = beatGalerUsersById.get(flow.linkUserId);
        if (!user) throw new Error("BeatGaler account no longer exists.");
        const existing = findUserByProvider(provider, identity.id);
        if (existing && existing.id !== user.id) throw new Error(`That ${provider === "x" ? "X" : "Google"} account is already connected to another BeatGaler account.`);
      } else {
        user = findUserByProvider(provider, identity.id);
        if (!user) {
          const preferred = provider === "x" ? identity.username : (identity.email ? identity.email.split("@")[0] : identity.name);
          const id = `usr_${crypto.randomBytes(12).toString("hex")}`;
          let username = provider === "x" && identity.username ? normalizeBeatGalerUsername(identity.username) : null;
          if (username && !(await claim.usernameAvailable(username, id))) throw new Error("This username belongs to another BeatGaler account.");
          // As in `main`: a generated name may be taken in PostgreSQL; try up to 20.
          for (let attempt = 0; !username; attempt += 1) {
            if (attempt === MAX_USERNAME_ATTEMPTS) throw new Error("Could not allocate a BeatGaler username. Try another name.");
            const candidate = uniqueUsername(preferred, provider);
            if (await claim.usernameAvailable(candidate, id)) username = candidate;
          }
          if (normalizedEmail && !(await claim.emailAvailable(normalizedEmail, id))) throw new Error("That email is already attached to a BeatGaler account.");
          user = {
            id,
            username,
            usernameSource: provider === "x" ? "x" : "beatgaler",
            email: provider === "google" ? normalizeEmail(identity.email) : null,
            passwordSalt: null,
            passwordHash: null,
            createdAt: Date.now(),
            storageChatId: null,
            storageChatTitle: null,
            storageCreatedAt: null,
            providers: {},
          };
          ensurePlanState(user);
          beatGalerUsers.set(username, user);
          beatGalerUsersById.set(user.id, user);
        }
      }
      if (flow.linkUserId && normalizedEmail && !user.email && !(await claim.emailAvailable(normalizedEmail, user.id))) {
        throw new Error("That email is already attached to a BeatGaler account.");
      }
      // Check once more after the identity-key waits. The callback holds the installation reservation.
      if (flow.linkUserId) {
        const live = !sessions.json
          ? await claim.sessionStored(flow.linkSessionHash, flow.linkUserId)
          : Boolean(await sessions.resolve(flow.linkSessionHash));
        if (!live) throw new Error(LINK_SESSION_INVALID);
      }
      user.providers = user.providers || {};
      user.providers[provider] = {
        ...identity,
        connectedAt: Date.now(),
        accessToken: tokenBody.access_token || null,
        refreshToken: tokenBody.refresh_token || user.providers?.[provider]?.refreshToken || null,
        tokenExpiresAt: Date.now() + Math.max(60, Number(tokenBody.expires_in || 7200)) * 1000,
        profileSyncedAt: Date.now(),
      };
      if (provider === "google" && !user.email && identity.email) user.email = normalizeEmail(identity.email);
      if (provider === "x" && identity.username) setUserUsername(user, identity.username, "x");
      await saveIdentity();
      return user;
    });
  };
}

module.exports = { createOAuthIdentityWriter };
