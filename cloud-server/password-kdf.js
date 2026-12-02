"use strict";

const crypto = require("crypto");

const SCRYPT_KEY_LENGTH = 64;
const PASSWORD_HASH_ALGORITHM = "scrypt-v1";
let passwordAuthorityResolver = null;

function setPasswordAuthorityResolver(resolver) {
  passwordAuthorityResolver = typeof resolver === "function" ? resolver : null;
}

// X130/X136: the only password valid right now: the last one this server accepted or, if there is none, the account's.
function currentCredential(user) {
  const override = currentOverride(String(user?.id || ""));
  return override
    ? { passwordHash: override.hash, passwordSalt: override.salt }
    : { passwordHash: user?.passwordHash || null, passwordSalt: user?.passwordSalt || null };
}

function hashPassword(password, saltHex) {
  return new Promise((resolve, reject) => {
    let salt;
    try {
      salt = Buffer.from(String(saltHex || ""), "hex");
    } catch (error) {
      reject(error);
      return;
    }

    crypto.scrypt(String(password), salt, SCRYPT_KEY_LENGTH, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey.toString("hex"));
    });
  });
}

function currentOverride(userId) {
  const override = passwordAuthorityResolver?.(userId);
  return override?.passwordHash && override?.passwordSalt
    ? { hash: override.passwordHash, salt: override.passwordSalt }
    : null;
}

// Returns what `issue` needs to repeat the check: the PostgreSQL credential, unless a local override verified the
// password (PostgreSQL may not have it until E5), and whether the override state is unchanged since the check.
async function verifyPasswordCredential(password, user) {
  try {
    const userId = String(user?.id || "");
    const override = currentOverride(userId);
    const { hash, salt } = override || { hash: user?.passwordHash, salt: user?.passwordSalt };
    const actual = Buffer.from(await hashPassword(password, salt), "hex");
    const expected = Buffer.from(String(hash || ""), "hex");
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    return {
      credential: override ? undefined : { hash, salt, algorithm: user.passwordHashAlgorithm || PASSWORD_HASH_ALGORITHM },
      isPasswordOverrideCurrent() {
        const current = currentOverride(userId);
        return current?.hash === override?.hash && current?.salt === override?.salt;
      },
    };
  } catch {
    return null;
  }
}

async function verifyPassword(password, user) {
  return Boolean(await verifyPasswordCredential(password, user));
}

module.exports = {
  SCRYPT_KEY_LENGTH,
  PASSWORD_HASH_ALGORITHM,
  hashPassword,
  verifyPassword,
  verifyPasswordCredential,
  setPasswordAuthorityResolver,
  currentCredential,
};
