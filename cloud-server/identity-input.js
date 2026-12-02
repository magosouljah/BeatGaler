'use strict';

const { hasPgTextCharacters } = require('./pg-text-characters');
const { validEmailAsProvided } = require('./auth-helpers');

function invalidInput(field) {
  return Object.assign(new TypeError('Invalid identity input.'), { code: 'IDENTITY_INPUT_INVALID', field });
}

function pgText(value, { max, field }) {
  if (typeof value !== 'string' || value.length > max || !hasPgTextCharacters(value)) {
    throw invalidInput(field);
  }
  return value;
}

// Validate a decoded JSON value. The field limit applies to each key and string value.
function pgJson(value, options) {
  const ancestors = new Set();
  function visit(node) {
    if (typeof node === 'string') return pgText(node, options);
    if (node === null || typeof node === 'boolean' || Number.isFinite(node)) return;
    if (typeof node !== 'object' || ancestors.has(node)) throw invalidInput(options.field);

    ancestors.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
    } else {
      const prototype = Object.getPrototypeOf(node);
      if (prototype !== Object.prototype && prototype !== null) throw invalidInput(options.field);
      for (const [key, item] of Object.entries(node)) {
        pgText(key, options);
        visit(item);
      }
    }
    ancestors.delete(node);
  }

  visit(value);
  return value;
}

function providerObject(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalidInput(field);
  return value;
}

function providerSubject(value, field) {
  const subject = pgText(value, { max: 255, field });
  if (!subject.trim()) throw invalidInput(field);
  return subject;
}

function addProfileName(identity, value) {
  if (typeof value !== 'string' || !value.trim()) return identity;
  try {
    identity.name = pgText(value, { max: 255, field: 'name' });
  } catch (error) {
    if (error.code !== 'IDENTITY_INPUT_INVALID') throw error;
  }
  return identity;
}

function decodeProviderIdentity(provider, raw) {
  if (provider === 'google') {
    const { sub, email: rawEmail, email_verified, name } = providerObject(raw, 'google');
    const id = providerSubject(sub, 'sub');
    const email = pgText(rawEmail, { max: 254, field: 'email' });
    if (!validEmailAsProvided(email)) throw invalidInput('email');
    return addProfileName({ id, email, email_verified: email_verified === true }, name);
  }
  if (provider === 'x') {
    const { data } = providerObject(raw, 'x');
    const { id: rawId, username: rawUsername, name } = providerObject(data, 'data');
    const id = providerSubject(rawId, 'id');
    const username = pgText(rawUsername, { max: 15, field: 'username' });
    if (!/^[a-z0-9_]+$/i.test(username)) throw invalidInput('username');
    return addProfileName({ id, username }, name);
  }
  throw invalidInput('provider');
}

module.exports = { pgText, pgJson, decodeProviderIdentity };
