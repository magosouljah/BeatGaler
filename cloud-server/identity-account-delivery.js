'use strict';

const { digest, normalizeManualCode, safeEqualHex } = require('./pending-signup-runtime');
const { retryDelay } = require('./account-mail-worker');

const resetMessages = new Map([
  ['password_reset', 'If an account matches, password reset instructions will be sent.'],
  ['email_verification', 'If the address can be verified, verification instructions will be sent.'],
]);

function createDeliveryPreparer({ encrypt, createId }) {
  return function prepareDelivery({
    kind, userId = null, signupId = null, subjectRef, destinationHash,
    publicPayload = {}, secretPayload, expiresAt = null,
  }) {
    const id = createId();
    const { ciphertext, nonce, keyVersion } = encrypt(JSON.stringify(secretPayload), {
      aad: `auth-delivery:${id}`,
    });

    return {
      id,
      kind,
      userId,
      signupId,
      subjectRef,
      destinationHash,
      publicPayload: structuredClone(publicPayload),
      secret: {
        ciphertext: ciphertext.toString('base64'),
        nonce: nonce.toString('base64'),
        keyVersion,
      },
      expiresAt,
    };
  };
}

async function writeDeliveryIntent(tx, { writeSubject, enqueue, delivery }) {
  await writeSubject(tx);
  return enqueue(tx, delivery);
}

function liveUntil(value, now) {
  return value instanceof Date && value.getTime() > now;
}

function signupProof(secret, pepper) {
  const code = normalizeManualCode(secret?.manual_code);
  if (!code || typeof secret?.link_token !== 'string' || !secret.link_token) return null;
  return { linkHash: digest(pepper, 'link', secret.link_token), codeHash: digest(pepper, 'code', code) };
}

function sameChallenge(current, proof) {
  const sha256 = /^[a-f0-9]{64}$/;
  return !!proof && sha256.test(current.linkHash) && sha256.test(current.codeHash)
    && safeEqualHex(current.linkHash, proof.linkHash) && safeEqualHex(current.codeHash, proof.codeHash);
}

function isCurrent(row, current, secret, proof, now) {
  if (current?.deleted !== false || typeof secret?.email !== 'string' || !secret.email) return false;
  if (row.kind === 'signup_verification') {
    return current.signupId === row.signupId && ['DELIVERY_PENDING', 'CODE_SENT'].includes(current.status)
      && current.email === secret?.email && liveUntil(current.expiresAt, now)
      && liveUntil(current.challengeExpiresAt, now) && sameChallenge(current, proof);
  }
  if (current.userId !== row.userId || !liveUntil(row.expiresAt, now)) return false;
  if (row.kind === 'email_changed_notice') return true;
  if (typeof secret.token !== 'string' || !secret.token) return false;
  if (current.subjectRef !== row.subjectRef || !liveUntil(current.expiresAt, now)) return false;
  if (row.kind === 'email_change_confirmation') {
    return current.status === 'PENDING' && current.email === secret?.email;
  }
  return resetMessages.has(row.kind) && current.consumed === false
    && current.email === secret?.email && current.accountEmail === current.email;
}

// The transaction port resolves only after confirmed COMMIT and client release.
// lockNext skips locked rows and includes due retries and expired or legacy SENDING.
// readCurrent reads the subject and database time in a fresh statement after locking.
function createDeliveryProcessor({ store, decrypt, signupPepper, createClaimId, alert, send, timeoutSignal = AbortSignal.timeout }) {
  function transition(tx, row, state, fields = {}) {
    return store.update(tx, row.id, { state, claimId: null, claimUntil: null, ...fields });
  }

  function retry(tx, row, attempts, now, errorCode) {
    return transition(tx, row, attempts >= 10 ? 'FAILED' : 'RETRYABLE', {
      attempts, errorCode, availableAt: new Date(now + retryDelay(attempts)),
    });
  }

  async function claim() {
    const decision = await store.transact(async tx => {
      const row = await store.lockNext(tx);
      if (!row) return null;
      if (row.attempts >= 10) {
        await transition(tx, row, 'FAILED');
        return null;
      }
      const attempts = row.attempts + 1;
      let secret;
      try {
        secret = await decrypt(row.secret, { aad: `auth-delivery:${row.id}` });
      } catch {
        const now = await store.now(tx);
        await retry(tx, row, attempts, now, 'DELIVERY_DECRYPT_FAILED');
        return { decryptFailed: true };
      }
      const proof = row.kind === 'signup_verification' ? signupProof(secret, signupPepper) : null;
      const { current, now } = await store.readCurrent(tx, row);
      if (!isCurrent(row, current, secret, proof, now)) {
        await transition(tx, row, 'CANCELLED');
        return null;
      }
      const claimId = createClaimId();
      await transition(tx, row, 'SENDING', { attempts, claimId, claimUntil: new Date(now + 60_000), errorCode: null });
      return { id: row.id, claimId, kind: row.kind, secret, proof };
    });
    if (decision?.decryptFailed) {
      alert('DELIVERY_DECRYPT_FAILED');
      return null;
    }
    return decision;
  }

  async function complete({ id, claimId, proof }, { ok }) {
    if (typeof claimId !== 'string' || !claimId) return false;
    const completed = await store.transact(async tx => {
      const row = await store.lockById(tx, id);
      if (row?.state !== 'SENDING' || row.claimId !== claimId) return null;
      const now = await store.now(tx);
      if (ok) await transition(tx, row, 'SENT', { sentAt: new Date(now), errorCode: null });
      else await retry(tx, row, row.attempts, now, 'DELIVERY_SEND_FAILED');
      return row;
    });
    if (ok && completed?.kind === 'signup_verification') {
      // Separate autocommit. The port compares both hashes and DELIVERY_PENDING atomically.
      await store.markSignupSent({ signupId: completed.signupId, proof });
    }
    return completed !== null;
  }

  async function runOnce() {
    const claimed = await claim();
    if (!claimed) return false;
    const signal = timeoutSignal(20_000);
    let onAbort;
    const timeout = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    let ok = false;
    try {
      const sending = Promise.resolve().then(() => {
        if (signal.aborted) return timeout;
        return send({ id: claimed.id, kind: claimed.kind, secret: claimed.secret },{ signal, sesTimeoutMs: 10_000 });
      });
      await Promise.race([timeout, sending]);
      ok = true;
    } catch {
      // Timeout is a failed attempt, not proof that the provider did not accept the message.
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    await complete(claimed, { ok });
    return true;
  }

  return { claim, complete, runOnce };
}

// Call after request validation, rate limiting and the global service check.
// The transaction port uses remainingMs for pool acquisition and checks it before BEGIN.
function createPublicDeliveryWindow({ now, delay, transact, deliveryConfigured, alert }) {
  let active = 0;

  return async function request(kind, work) {
    if (!resetMessages.has(kind)) throw new TypeError('Unsupported public delivery');
    const startedAt = now();
    const response = delay(1500);
    const remainingMs = () => Math.max(0, 1200 - (now() - startedAt));
    const report = code => {
      try { alert(code); } catch { /* Observability cannot affect the public response. */ }
    };
    if (deliveryConfigured) {
      if (active >= 20) report('PUBLIC_DELIVERY_SATURATED');
      else {
        active += 1;
        const budget = {
          remainingMs,
          transact: command => {
            if (!remainingMs()) return;
            return transact({ remainingMs }, tx => {
              if (remainingMs()) return command(tx);
            });
          },
        };
        void Promise.resolve().then(() => {
          if (remainingMs()) return work(budget);
        }).catch(() => {
          report('PUBLIC_DELIVERY_FAILED');
        }).finally(() => {
          active -= 1;
        });
      }
    }
    await response;
    return { status: 202, body: { ok: true, message: resetMessages.get(kind), delivery_configured: deliveryConfigured } };
  };
}

module.exports = { createDeliveryPreparer, writeDeliveryIntent, createDeliveryProcessor, createPublicDeliveryWindow };
