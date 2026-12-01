'use strict';

const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createSessionSecurityRuntime } = require('../../session-security');
const { sha256String } = require('../../auth-helpers');

// Comparte en `req` el resultado que deja el resolvedor real (session-security) para esa credencial.
async function resolveRequest(req, { dataDir, now, sessions }) {
  const security = createSessionSecurityRuntime({ dataDir, ...(now && { now }), ...(sessions && { sessions }) });
  const res = { setHeader() {}, getHeader() {}, status() { return this; }, json() { return this; } };
  await security.requestMiddleware(req, res, () => {});
  return req;
}

// Puerto de sesiones en memoria, con la interfaz del de PostgreSQL. `calls` registra cada operación. `before[operación]`
// se espera antes de aplicarla (la respuesta de PG o el COMMIT); si rechaza, no se aplica nada.
function createMemorySessionPort({ userExists = () => true } = {}) {
  const rows = new Map();
  const calls = [];
  const before = {};
  async function run(operation, input, apply) {
    calls.push([operation, input]);
    await before[operation]?.(input);
    return apply();
  }
  const live = row => row && row.expires_at > Date.now() && userExists(row.user_id);
  return {
    rows, calls, before,
    count: operation => calls.filter(([name]) => name === operation).length,
    resolve: hash => run('resolve', hash, () => (live(rows.get(hash)) ? { ...rows.get(hash) } : null)),
    issue: input => run('issue', input, () => {
      if (input.isPasswordOverrideCurrent && !input.isPasswordOverrideCurrent()) {
        throw Object.assign(new Error('SESSION_INVALID'), { code: 'SESSION_INVALID' });
      }
      const token = randomBytes(32).toString('base64url');
      rows.set(sha256String(token), {
        session_key_hash: sha256String(token), user_id: input.userId, created_at: new Date(), expires_at: new Date(Date.now() + 60_000),
      });
      return token;
    }),
    revoke: input => run('revoke', input, () => Number(
      rows.get(input.sessionHash)?.user_id === input.userId && rows.delete(input.sessionHash))),
    revokeAll: input => run('revokeAll', input, () => [...rows.values()]
      .filter(row => row.user_id === input.userId && row.session_key_hash !== (input.exceptHash ?? null))
      .map(row => rows.delete(row.session_key_hash)).length),
    list: userId => run('list', userId, () => [...rows.values()].filter(row => row.user_id === userId && live(row))),
  };
}

// Doble de `pg.Pool` para el SQL de identity-sessions y del delta heredado. `rows` contiene las sesiones confirmadas.
// `before.resolve` y `before.sessionCommit` se esperan antes de la lectura o de un COMMIT que cambia sesiones.
function createSessionPoolDouble({ userExists = () => true } = {}) {
  const rows = new Map();
  const statements = [];
  const before = {};
  const double = { rows, statements, before, borrowed: 0, resolves: 0 };
  double.query = async (sql, values = []) => {
    statements.push(sql);
    if (!/FROM auth_sessions AS s/.test(sql)) return { rows: [], rowCount: 1 };
    const live = row => row && row.expires_at > Date.now() && userExists(row.user_id);
    if (/ORDER BY s\.created_at/.test(sql)) return { rows: [...rows.values()].filter(row => row.user_id === values[0] && live(row)) };
    double.resolves += 1;
    await before.resolve?.(values[0]);
    const row = rows.get(values[0]);
    return { rows: live(row) ? [{ ...row }] : [] };
  };
  double.connect = async () => {
    double.borrowed += 1;
    let changes = [];
    return Object.assign(new EventEmitter(), {
      async query(input, params) {
        const text = input.text ?? input;
        const values = input.values ?? params ?? [];
        const command = text.trim().split(/\s/)[0];
        statements.push(text);
        if (text.startsWith('INSERT INTO auth_sessions')) {
          const [hash, userId] = values;
          changes.push(() => rows.set(hash, {
            session_key_hash: hash, user_id: userId, created_at: new Date(), expires_at: new Date(Date.now() + 60_000),
          }));
        } else if (text.startsWith('DELETE FROM auth_sessions')) {
          const [userId, hash] = values;
          const all = text.includes('IS DISTINCT FROM');
          changes.push(() => {
            for (const row of [...rows.values()]) {
              if (row.user_id === userId && (all ? row.session_key_hash !== hash : row.session_key_hash === hash)) rows.delete(row.session_key_hash);
            }
          });
        } else if (command === 'COMMIT') {
          if (changes.length) await before.sessionCommit?.();
          for (const change of changes) change();
          changes = [];
        } else if (command === 'ROLLBACK') changes = [];
        // El comando de sesión exige una fila del usuario. El testigo lee cero filas: no acredita nada.
        if (/^SELECT (?:id|1) FROM users/.test(text.trim())) return { rows: [], rowCount: userExists(values[0]) ? 1 : 0 };
        return { command, rows: [], rowCount: 1 };
      },
      release() { double.borrowed -= 1; },
    });
  };
  return double;
}

module.exports = { createMemorySessionPort, createSessionPoolDouble, resolveRequest };
