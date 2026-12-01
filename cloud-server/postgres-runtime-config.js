'use strict';

const { requiredEnv } = require('./runtime-env');

function integerEnv(value, fallback, { min, max, name }) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function postgresConfig(env = requiredEnv()) {
  const enabled = String(env.BEATGALER_POSTGRES_ENABLED || '').toLowerCase() === 'true';
  const connectionString = String(env.DATABASE_URL || '').trim();
  if (enabled && !connectionString) {
    throw new Error('BEATGALER_POSTGRES_ENABLED=true requires DATABASE_URL.');
  }
  const sslMode = String(env.BEATGALER_POSTGRES_SSL_MODE || 'require').toLowerCase();
  if (!['disable', 'require'].includes(sslMode)) {
    throw new Error('BEATGALER_POSTGRES_SSL_MODE must be disable or require.');
  }
  return Object.freeze({
    enabled,
    connectionString: enabled ? connectionString : '',
    max: integerEnv(env.BEATGALER_POSTGRES_POOL_MAX, 10, { min: 1, max: 100, name: 'BEATGALER_POSTGRES_POOL_MAX' }),
    externalWaitMax: integerEnv(env.BEATGALER_POSTGRES_EXTERNAL_WAIT_POOL_MAX, 3, { min: 1, max: 100, name: 'BEATGALER_POSTGRES_EXTERNAL_WAIT_POOL_MAX' }),
    connectionTimeoutMillis: integerEnv(env.BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS, 5000, { min: 100, max: 60000, name: 'BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS' }),
    idleTimeoutMillis: integerEnv(env.BEATGALER_POSTGRES_IDLE_TIMEOUT_MS, 30000, { min: 1000, max: 600000, name: 'BEATGALER_POSTGRES_IDLE_TIMEOUT_MS' }),
    statementTimeoutMillis: integerEnv(env.BEATGALER_POSTGRES_STATEMENT_TIMEOUT_MS, 15000, { min: 100, max: 300000, name: 'BEATGALER_POSTGRES_STATEMENT_TIMEOUT_MS' }),
    ssl: enabled && sslMode === 'require' ? { rejectUnauthorized: true } : false,
  });
}

function createPostgresPool(Pool, env = requiredEnv(), options = {}) {
  if (typeof Pool !== 'function') throw new Error('A PostgreSQL Pool constructor is required.');
  const { externalWait = false } = options;
  const config = postgresConfig(env);
  if (!config.enabled) return null;
  const pool = new Pool({
    connectionString: config.connectionString,
    max: externalWait ? config.externalWaitMax : config.max,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    idleTimeoutMillis: config.idleTimeoutMillis,
    statement_timeout: config.statementTimeoutMillis,
    ssl: Object.hasOwn(options, 'ssl') ? options.ssl : config.ssl,
    application_name: externalWait ? 'beatgaler-cloud-external-wait' : 'beatgaler-cloud',
  });
  pool.on('error', () => console.error('[postgres-pool] idle-client-error'));
  // pg solo mantiene su propio oyente mientras el cliente está inactivo.
  pool.on('connect', (client) => {
    client.on('error', () => console.error('[postgres-pool] client-error'));
  });
  return pool;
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

async function unlockExternalWaitClient(client, discard, sql, key) {
  try {
    const result = await client.query(sql, [key]);
    if (result.rows?.[0]?.pg_advisory_unlock === false) discard();
  } catch (_) {
    discard();
  }
}

function withExternalWaitLock(pool, hash, key, action) {
  return withExternalWaitClient(pool, async (client, discard) => {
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
}

module.exports = { postgresConfig, createPostgresPool, withExternalWaitClient, unlockExternalWaitClient, withExternalWaitLock };
