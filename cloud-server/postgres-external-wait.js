'use strict';

// Sesiones que conservan un advisory lock mientras esperan a un proveedor. Usan su propio pool acotado
// para no quitar capacidad a la identidad. Orden único: pool de espera → pool principal.

const DEFAULT_WAIT_MS = 15_000;
const UNLOCK_WAIT_MS = 2_000;

// Dentro de cada servicio, solo el primero de cada clave ocupa un cliente; el resto espera en memoria, con plazo.
// El advisory lock de PostgreSQL sigue siendo la exclusión real entre procesos.
async function enterQueue(tails, key, waitMs) {
  const previous = tails.get(key);
  const turn = Promise.withResolvers();
  const tail = Promise.all([previous, turn.promise]);
  tails.set(key, tail);
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  if (!previous) return turn.resolve;

  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('External wait queue timed out.'), {
      code: 'EXTERNAL_WAIT_QUEUE_TIMEOUT',
    })), waitMs);
  });
  try {
    await Promise.race([previous, expired]);
    return turn.resolve;
  } catch (error) {
    turn.resolve();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function withExternalWaitClient(pool, action) {
  const client = await pool.connect();
  let destroy = false;
  const discard = () => { destroy = true; };
  client.on?.('error', discard);
  try {
    return await action(client, discard);
  } finally {
    client.removeListener?.('error', discard);
    client.release(destroy);
  }
}

// Un cliente que no demuestra haber soltado el lock se destruye: PostgreSQL lo libera al cerrar la sesión.
async function unlockExternalWaitClient(client, discard, sql, key) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('External wait unlock timed out.')), UNLOCK_WAIT_MS);
  });
  try {
    const result = await Promise.race([client.query(sql, [key]), expired]);
    if (result.rows?.[0]?.pg_advisory_unlock === false) discard();
  } catch (_) {
    discard();
  } finally {
    clearTimeout(timer);
  }
}

function createExternalWaitLock(pool, hash) {
  const tails = new Map();
  return async function withLock(key, action) {
    const leaveQueue = await enterQueue(tails, key, pool.options?.statement_timeout || DEFAULT_WAIT_MS);
    try {
      return await withExternalWaitClient(pool, async (client, discard) => {
        try {
          await client.query('SELECT pg_advisory_lock(' + hash + ')', [key]);
        } catch (error) {
          discard();
          throw error;
        }
        try {
          return await action(client);
        } finally {
          await unlockExternalWaitClient(client, discard, 'SELECT pg_advisory_unlock(' + hash + ')', key);
        }
      });
    } finally {
      leaveQueue();
    }
  };
}

module.exports = { withExternalWaitClient, unlockExternalWaitClient, createExternalWaitLock };
