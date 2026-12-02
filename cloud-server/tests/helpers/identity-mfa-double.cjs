'use strict';

const { serialize, deserialize } = require('node:v8');
const { createHmac } = require('node:crypto');
const { sha256String } = require('../../auth-helpers');
const { createIdentityAccountAuth } = require('../../identity-account-auth');
const { createIdentityAccountMfa, reencryptAccountReceipt } = require('../../identity-account-mfa');
const { normalizeSecretKeyring } = require('../../secret-keyring');

const userId = 'mfa-user';
const actor = { userId, sessionHash: sha256String('s1') };
const other = { userId, sessionHash: sha256String('s2') };
const password = 'fixture password';
const passwordHash = 'a'.repeat(128);
const epoch = 'a'.repeat(32);
const clone = value => deserialize(serialize(value));
const rows = (...rows) => ({ rows, rowCount: rows.length });

function totp(secret, at) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = [];
  let accumulator = 0;
  let length = 0;
  for (const letter of secret) {
    accumulator = (accumulator << 5) | alphabet.indexOf(letter);
    length += 5;
    if (length >= 8) {
      length -= 8;
      bytes.push((accumulator >>> length) & 255);
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  return String((digest.readUInt32BE(digest[19] % 16) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

function fixture(options = {}) {
  let now = Date.UTC(2026, 11, 2);
  let mono = 0;
  let noticeId = 0;
  let abortNotice = false;
  let validEpoch = true;
  let failPrefix = null;
  let state = {
    generation: 1n, factor: null, codes: new Set(), tokens: new Map(), notices: [],
    sessions: new Set([actor.sessionHash, other.sessionHash]), emailPending: false, mailCancelled: false,
  };
  const live = (s, user, session) => user === userId && s.sessions.has(session);
  const recent = token => token.expires > now;
  const remaining_ms = token => token.expires - now;
  const queryFor = s => async (statement, args = []) => {
    const sql = statement.replace(/\s+/g, ' ').trim();
    const [user, a, b] = args;
    if (failPrefix && sql.startsWith(failPrefix)) throw new Error('injected statement failure');
    if (sql.startsWith('SELECT u.username, u.auth_generation')) {
      if (!live(s, user, a)) return rows();
      return rows({ username: 'mfa-fixture', generation: String(s.generation), hash: passwordHash,
        salt: '01', algorithm: 'scrypt-v1', factor_id: s.factor?.id ?? null, ...s.factor });
    }
    if (sql.startsWith('SELECT id FROM users')) return user === userId ? rows({ id: userId }) : rows();
    if (sql.startsWith('SELECT s.session_key_hash')) return live(s, user, a) ? rows({ session_key_hash: a }) : rows();
    if (sql.startsWith('SELECT 1 FROM users u')) return user === userId && a === String(s.generation) ? rows({}) : rows();
    if (sql.startsWith('SELECT id FROM mfa_factors')) return s.factor ? rows({ id: s.factor.id }) : rows();
    if (sql.startsWith('SELECT 1 FROM provider_identities')) return a === 'google' && b === 'linked' ? rows({}) : rows();
    if (sql.startsWith('SELECT pg_stat_clear_snapshot')) return rows({});
    if (sql.includes('pg_stat_activity')) return rows({ valid: validEpoch && user.endsWith(epoch) });
    if (sql.startsWith('UPDATE auth_email_changes SET state =')) {
      if (!s.emailPending) return rows();
      s.emailPending = false;
      return rows({ request_id: 'challenge' });
    }
    if (sql.startsWith('UPDATE users SET auth_generation')) {
      s.generation += 1n;
      return rows({ generation: String(s.generation) });
    }
    if (sql.startsWith('INSERT INTO mfa_factors')) {
      if (s.factor && sql.includes('WHERE NOT mfa_factors.enabled')) return rows();
      s.factor = { id: user, secret_ciphertext: b, secret_nonce: args[3], secret_key_version: args[4] };
      return rows({});
    }
    if (sql.startsWith('DELETE FROM mfa_factors')) {
      if (s.factor?.id !== a) return rows();
      s.factor = null;
      return rows({});
    }
    if (sql.startsWith('INSERT INTO mfa_recovery_codes')) {
      for (const hash of a) {
        if (s.codes.has(hash)) throw new Error('duplicate recovery hash');
        s.codes.add(hash);
      }
      return rows(...a);
    }
    if (sql.startsWith('DELETE FROM mfa_recovery_codes')) {
      if (sql.includes('AND code_hash = $2')) return s.codes.delete(a) ? rows({}) : rows();
      s.codes.clear();
      return rows();
    }
    if (sql.startsWith('SELECT user_id, session_key_hash, token_hash')) {
      const token = [...s.tokens.values()].find(t => t.user_id === user && t.session_key_hash === a &&
        (sql.includes('request_hash = $3') ? t.request_hash === b : t.token_hash === b) &&
        (!sql.includes('AND consumed_at IS NULL') || t.consumed_at === null) &&
        (!sql.includes('AND expires_at > statement_timestamp()') || recent(t)));
      return token ? rows({ ...token, remaining_ms: remaining_ms(token) }) : rows();
    }
    if (sql.startsWith('INSERT INTO account_tokens')) {
      const [user_id, session_key_hash, token_hash, method, request_hash, ttl, receipt_ciphertext,
        receipt_nonce, receipt_key_version] = args;
      if (s.tokens.has(token_hash) || (request_hash && [...s.tokens.values()].some(
        t => t.session_key_hash === session_key_hash && t.request_hash === request_hash))) throw new Error('duplicate token');
      const token = { user_id, session_key_hash, token_hash, method, request_hash, expires: now + ttl,
        consumed_at: null, receipt_ciphertext, receipt_nonce, receipt_key_version };
      s.tokens.set(token_hash, token);
      return rows({ remaining_ms: remaining_ms(token) });
    }
    if (sql.startsWith('UPDATE account_tokens SET consumed_at')) {
      const token = s.tokens.get(b);
      if (token?.session_key_hash !== a || !recent(token) || token.consumed_at !== null) return rows();
      Object.assign(token, { consumed_at: now, receipt_ciphertext: args[3], receipt_nonce: args[4], receipt_key_version: args[5] });
      return rows({});
    }
    if (sql.startsWith('DELETE FROM account_tokens')) {
      const removed = [];
      for (const token of s.tokens.values()) {
        if (token.user_id !== user ||
            (sql.includes('session_key_hash = $2') && token.session_key_hash !== a) ||
            (sql.includes('token_hash <> $2') && token.token_hash === a) ||
            (sql.includes('token_hash = $3') && token.token_hash !== b) ||
            (sql.includes('consumed_at IS NULL') && token.consumed_at !== null) ||
            (sql.includes('expires_at > statement_timestamp()') && !recent(token))) continue;
        s.tokens.delete(token.token_hash);
        removed.push(token);
      }
      return rows(...removed);
    }
    if (sql.startsWith('DELETE FROM auth_sessions')) return s.sessions.delete(a) ? rows({}) : rows();
    if (sql.startsWith('UPDATE direct_capabilities')) return rows();
    if (sql.startsWith('INSERT INTO account_notices')) {
      if (abortNotice) throw new Error('notice write refused');
      s.notices.push(b);
      return rows({});
    }
    if (sql.startsWith('DELETE FROM account_notices')) return rows();
    throw new Error('Unsupported statement in MFA double');
  };
  async function run(work) {
    const draft = clone(state);
    await work.before?.({ query: queryFor(state) });
    const result = await work({ query: queryFor(draft), state: draft });
    state = draft;
    return result;
  }
  const auth = createIdentityAccountAuth({
    cancelDeliveries: (tx, filter) => { tx.state.mailCancelled = filter.subjectRef === 'challenge'; },
  });
  let keyring = normalizeSecretKeyring({ key: Buffer.alloc(32, 1), keyVersion: 1 });
  const makeMfa = () => createIdentityAccountMfa({
    bump: auth.bump, keyring, now: () => now, monotonicNow: () => mono, ...options,
    derivePassword: async value => value === password ? passwordHash : 'b'.repeat(128),
  });
  let mfa = makeMfa();
  const api = {
    get mfa() { return mfa; },
    get state() { return state; },
    get keyring() { return keyring; },
    run, auth,
    advance: ms => { now += ms; mono += ms; },
    advanceWall: ms => { now += ms; },
    code: secret => totp(secret, now),
    notice: () => `notice-${++noticeId}`,
    abortNotice: value => { abortNotice = value; },
    setEpoch: value => { validEpoch = value; },
    // Fails the next statements that start with this prefix inside a transaction; the draft is discarded.
    failOn: prefix => { failPrefix = prefix; },
    setup: (who = actor) => mfa.setupMfa(queryFor(state), who),
    inspect: (who = actor) => mfa.inspectMfa(queryFor(state), who),
    async proof(code, who = actor, supplied = password) {
      return mfa.provePassword(await api.inspect(who), supplied, code);
    },
    async enable(who = actor) {
      const setup = await api.setup(who);
      return run(tx => mfa.enableMfa(tx, { actor: who, code: api.code(setup.secret), noticeId: api.notice() }));
    },
    async issue(proof, who = actor) {
      return run(tx => mfa.issueReauth(tx, { actor: who, proof, epoch }));
    },
    async regenerate(token, who = actor) {
      return run(tx => mfa.regenerateRecovery(tx, { actor: { ...who, permitHash: sha256String(token) }, noticeId: api.notice() }));
    },
    rotate() {
      const version = keyring.activeKeyVersion + 1;
      // Keep the factor key because this double rotates receipts only. Retire the previous receipt key.
      const keys = { 1: keyring.resolveKey(1), [version]: Buffer.alloc(32, version) };
      const target = normalizeSecretKeyring({ keys, activeKeyVersion: version });
      const reciphered = clone(state.tokens);
      for (const [hash, row] of reciphered) {
        if (!recent(row)) reciphered.delete(hash);
        else if (row.receipt_ciphertext) {
          const rotated = reencryptAccountReceipt(row, keyring, target);
          Object.assign(row, { receipt_ciphertext: rotated.ciphertext, receipt_nonce: rotated.nonce,
            receipt_key_version: rotated.keyVersion });
        }
      }
      state.tokens = reciphered;
      keyring = target;
      mfa = makeMfa();
    },
  };
  return api;
}

module.exports = { actor, other, fixture, totp };
