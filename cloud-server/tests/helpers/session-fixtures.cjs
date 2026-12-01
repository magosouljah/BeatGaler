'use strict';

const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createSessionSecurityRuntime } = require('../../session-security');
const { sha256String } = require('../../auth-helpers');

// Comparte en `req` el resultado que deja el resolvedor real (session-security) para esa credencial.
async function resolveRequest(req, { dataDir, now, sessions }) {
  const security = createSessionSecurityRuntime({ dataDir, ...(now && { now }), ...(sessions && { sessions }) });
  const res = { setHeader() {}, getHeader() {}, status() { return this; }, json() { return this; } };
  await security.requestMiddleware(req, res, () => {});
  return req;
}

// Deja en el estado JSON lo que el adaptador escribiría al vincular la instalación en esa sesión.
function seedJsonInstallation(dataDir, { sessionHash, userId, installationId, expiresAt = Date.now() + 60_000 }) {
  for (const [name, change] of [
    ['cloud-data.json', data => ({ ...data, linkedAccounts: { ...data.linkedAccounts, [installationId]: { beatgalerAccountId: userId } } })],
    ['authz-session-bindings.json', data => ({ ...data, [sessionHash]: { installationId, tenantId: userId, boundAt: 1, expiresAt } })],
  ]) {
    const file = path.join(dataDir, name);
    const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    fs.writeFileSync(file, JSON.stringify(change(current)));
  }
}

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// Puerto de sesiones e instalaciones en memoria, con la interfaz del de PostgreSQL. `calls` registra cada operación.
// `before[operación]` se espera antes de aplicarla (la respuesta de PG o el COMMIT); si rechaza, no se aplica nada.
// `owners` es instalación → usuario y `reserved`, instalación → token.
function createMemorySessionPort({ userExists = () => true } = {}) {
  const rows = new Map();
  const owners = new Map();
  const reserved = new Map();
  const calls = [];
  const before = {};
  async function run(operation, input, apply) {
    calls.push([operation, input]);
    await before[operation]?.(input);
    return apply();
  }
  const live = row => row && row.expires_at > Date.now() && userExists(row.user_id);
  function bind({ installationId, token = null }, userId) {
    const ownerId = owners.get(installationId);
    if (ownerId && ownerId !== userId) throw failure('INSTALLATION_CONFLICT');
    if (!ownerId && token !== null && reserved.get(installationId) !== token) throw failure('INSTALLATION_RESERVATION_LOST');
    if (!ownerId && token === null && reserved.has(installationId)) throw failure('INSTALLATION_CLAIM_BUSY');
    owners.set(installationId, userId);
    reserved.delete(installationId);
  }
  function requireLive({ userId, sessionHash }) {
    const row = rows.get(sessionHash);
    if (!live(row) || row.user_id !== userId) throw failure('SESSION_INVALID');
    return row;
  }
  const unbind = ({ userId, installationId }) => owners.get(installationId) === userId && owners.delete(installationId);
  const installations = {
    owner: id => run('owner', id, () => owners.get(id) ?? null),
    list: userId => run('listInstallations', userId, () => [...owners].filter(([, owner]) => owner === userId).map(([id]) => id)),
    reserve: input => run('reserve', input, () => {
      const ownerId = owners.get(input.installationId);
      if (ownerId) return ownerId === input.userId ? 'owned' : 'conflict';
      if (![undefined, input.token].includes(reserved.get(input.installationId))) return 'busy';
      reserved.set(input.installationId, input.token);
      return 'reserved';
    }),
    renew: input => run('renew', input, () => {
      const ownerId = owners.get(input.installationId);
      if (ownerId ? ownerId !== input.userId : reserved.get(input.installationId) !== input.token) {
        throw failure('INSTALLATION_RESERVATION_LOST');
      }
    }),
    release: input => run('release', input, () => reserved.get(input.installationId) === input.token
      && reserved.delete(input.installationId)),
    link: input => run('link', input, () => {
      const row = requireLive(input);
      bind(input.installation, input.userId);
      row.installation_id = input.installation.installationId;
    }),
    linkNewAccount: input => run('linkNewAccount', input, () => bind(input.installation, input.userId)),
    unlink: input => run('unlink', input, () => {
      if (requireLive(input).installation_id !== input.installationId) throw failure('INSTALLATION_NOT_AUTHORIZED');
      return unbind(input);
    }),
  };
  return {
    rows, owners, reserved, calls, before, installations,
    count: operation => calls.filter(([name]) => name === operation).length,
    resolve: hash => run('resolve', hash, () => {
      const row = rows.get(hash);
      if (!live(row)) return null;
      const own = row.installation_id && owners.get(row.installation_id) === row.user_id;
      return { ...row, installation_id: row.installation_id ?? null, installation_linked_at: own ? new Date(1000) : null };
    }),
    issue: input => run('issue', input, () => {
      if (input.isPasswordOverrideCurrent && !input.isPasswordOverrideCurrent()) {
        throw failure('SESSION_INVALID');
      }
      if (input.installation) bind(input.installation, input.userId);
      const token = randomBytes(32).toString('base64url');
      rows.set(sha256String(token), {
        session_key_hash: sha256String(token), user_id: input.userId, created_at: new Date(), expires_at: new Date(Date.now() + 60_000),
        installation_id: input.installation?.installationId ?? null,
      });
      return token;
    }),
    revoke: input => run('revoke', input, () => {
      const row = rows.get(input.sessionHash);
      if (row?.user_id !== input.userId) return 0;
      if ((row.installation_id ?? input.installationId) === input.installationId) unbind(input);
      return Number(rows.delete(input.sessionHash));
    }),
    revokeAll: input => run('revokeAll', input, () => [...rows.values()]
      .filter(row => row.user_id === input.userId && row.session_key_hash !== (input.exceptHash ?? null))
      .map(row => rows.delete(row.session_key_hash)).length),
    list: userId => run('list', userId, () => [...rows.values()].filter(row => row.user_id === userId && live(row))),
  };
}

// Doble de `pg.Pool` para el SQL de identity-sessions, identity-installations y del delta heredado. `rows` contiene las
// sesiones confirmadas e `installations`, los vínculos y reservas confirmados. No simula bloqueos: las carreras se prueban
// con PostgreSQL. `before.resolve`, `before.owner`, `before.userLock`, `before.reserve`, `before.renew` y `before.sessionCommit` se
// esperan antes de la lectura, la reserva, la renovación o un COMMIT que cambia sesiones. `after.commit` se ejecuta con
// un COMMIT ya aplicado: si rechaza, se pierde el acuse y decide el testigo. `acquired` cuenta los clientes pedidos y
// `borrowed`, los que siguen prestados.
function createSessionPoolDouble({ userExists = () => true } = {}) {
  const rows = new Map();
  const installations = new Map();
  const statements = [];
  const before = {};
  const after = {};
  const commandIds = new Map();
  const double = { rows, installations, statements, before, after, borrowed: 0, acquired: 0, resolves: 0 };
  const ownerRows = installation => ({ rows: installation?.user_id ? [{ user_id: installation.user_id }] : [] });
  double.query = async (sql, values = []) => {
    statements.push(sql);
    if (sql.startsWith('SELECT i.user_id FROM account_installations')) {
      await before.owner?.(values[0]);
      return ownerRows(installations.get(values[0]));
    }
    if (sql.startsWith('SELECT i.installation_id FROM account_installations')) {
      return { rows: [...installations].filter(([, row]) => row.user_id === values[0]).map(([id]) => ({ installation_id: id })) };
    }
    if (!/FROM auth_sessions AS s/.test(sql)) return { rows: [], rowCount: 1 };
    const live = row => row && row.expires_at > Date.now() && userExists(row.user_id);
    if (/ORDER BY s\.created_at/.test(sql)) return { rows: [...rows.values()].filter(row => row.user_id === values[0] && live(row)) };
    double.resolves += 1;
    await before.resolve?.(values[0]);
    const row = rows.get(values[0]);
    if (!live(row)) return { rows: [] };
    const link = installations.get(row.installation_id);
    return { rows: [{ ...row, installation_linked_at: link?.user_id === row.user_id ? link.linked_at : null }] };
  };

  // Aplica una sentencia sobre `account_installations` a la copia de la transacción. Devuelve null si no es una de ellas.
  function applyInstallation(text, values, staged) {
    const [id, second, third] = values;
    const row = staged.has(id) ? staged.get(id) : installations.get(id);
    const free = !row || (!row.user_id && row.reserved_until <= Date.now());
    const set = value => { staged.set(id, value); return { rows: [], rowCount: 1 }; };
    const none = { rows: [], rowCount: 0 };
    if (/^INSERT INTO account_installations AS i \(installation_id, user_id/.test(text)) {
      return free || row.user_id === second ? set({ user_id: second, linked_at: new Date() }) : none;
    }
    if (/^UPDATE account_installations\s+SET user_id/.test(text)) {
      return row && (row.user_id === second || (!row.user_id && row.reserved_by === third))
        ? set({ user_id: second, linked_at: new Date() }) : none;
    }
    const reservation = () => set({ reserved_by: third, reserved_until: Date.now() + second });
    if (text.startsWith('INSERT INTO account_installations AS i (installation_id, reserved_until')) {
      return free || (!row.user_id && row.reserved_by === third) ? reservation() : none;
    }
    if (/^UPDATE account_installations SET reserved_until/.test(text)) {
      const vigente = !text.includes('> clock_timestamp()') || row?.reserved_until > Date.now();
      return row && !row.user_id && row.reserved_by === third && vigente ? reservation() : none;
    }
    if (/^DELETE FROM account_installations\s+WHERE installation_id = \$1 AND user_id IS NULL/.test(text)) {
      return row && !row.user_id && row.reserved_by === second ? set(null) : none;
    }
    if (text.startsWith('DELETE FROM account_installations')) return row?.user_id === second ? set(null) : none;
    if (text.startsWith('SELECT i.user_id FROM account_installations')) return ownerRows(row);
    if (text.startsWith('SELECT 1 FROM account_installations')) return { rows: [], rowCount: row ? 1 : 0 };
    return null;
  }

  double.connect = async () => {
    double.borrowed += 1;
    double.acquired += 1;
    let changes = [];
    const staged = new Map();
    const live = row => row && row.expires_at > Date.now() && userExists(row.user_id);
    return Object.assign(new EventEmitter(), {
      async query(input, params) {
        const text = input.text ?? input;
        const values = input.values ?? params ?? [];
        const command = text.trim().split(/\s/)[0];
        statements.push(text);
        if (text.startsWith('INSERT INTO account_installations AS i (installation_id, reserved_until')) await before.reserve?.(values[0]);
        if (text.startsWith('SELECT 1 FROM account_installations')) await before.renew?.(values[0]);
        if (text.startsWith('SELECT id FROM users')) await before.userLock?.(values[0]);
        const applied = applyInstallation(text, values, staged);
        if (applied) return { command, ...applied };
        if (text.startsWith('INSERT INTO auth_sessions')) {
          const [hash, userId, , installationId] = values;
          changes.push(() => rows.set(hash, {
            session_key_hash: hash, user_id: userId, created_at: new Date(), expires_at: new Date(Date.now() + 60_000),
            installation_id: installationId ?? null,
          }));
        } else if (text.startsWith('UPDATE auth_sessions SET installation_id')) {
          const [userId, hash, installationId] = values;
          if (rows.get(hash)?.user_id !== userId) return { command, rows: [], rowCount: 0 };
          changes.push(() => { if (rows.has(hash)) rows.get(hash).installation_id = installationId; });
        } else if (text.startsWith('UPDATE users SET identity_command_id')) {
          changes.push(() => commandIds.set(values[0], values[1]));
        } else if (text.startsWith('SELECT identity_command_id')) {
          return { command, rows: [{ identity_command_id: commandIds.get(values[0]) ?? null }], rowCount: 1 };
        } else if (/^SELECT 1\s+FROM auth_sessions AS s/.test(text)) {
          // El testigo: sesión vigente y, si se pide, asociada a una instalación de ese usuario.
          const [hash, userId, installationId] = values;
          const row = rows.get(hash);
          const linked = !installationId
            || (row?.installation_id === installationId && installations.get(installationId)?.user_id === userId);
          return { command, rows: [], rowCount: live(row) && row.user_id === userId && linked ? 1 : 0 };
        } else if (text.startsWith('SELECT installation_id FROM auth_sessions')) {
          const row = rows.get(values[1]);
          const own = row?.user_id === values[0] ? [{ installation_id: row.installation_id ?? null }] : [];
          return { command, rows: own, rowCount: own.length };
        } else if (text.startsWith('DELETE FROM auth_sessions')) {
          const [userId, hash] = values;
          const all = text.includes('IS DISTINCT FROM');
          const matches = () => [...rows.values()].filter(row => row.user_id === userId
            && (all ? row.session_key_hash !== hash : row.session_key_hash === hash));
          changes.push(() => { for (const row of matches()) rows.delete(row.session_key_hash); });
          return { command, rows: matches().map(row => ({ installation_id: row.installation_id ?? null })), rowCount: matches().length };
        } else if (command === 'COMMIT') {
          if (changes.length) await before.sessionCommit?.();
          for (const change of changes) change();
          for (const [id, row] of staged) { if (row) installations.set(id, row); else installations.delete(id); }
          changes = [];
          staged.clear();
          await after.commit?.();
        } else if (command === 'ROLLBACK') {
          changes = [];
          staged.clear();
        }
        // El comando de identidad exige una fila del usuario.
        if (/^SELECT (?:id|1) FROM users/.test(text.trim())) return { rows: [], rowCount: userExists(values[0]) ? 1 : 0 };
        return { command, rows: [], rowCount: 1 };
      },
      release() { double.borrowed -= 1; },
    });
  };
  return double;
}

module.exports = { createMemorySessionPort, createSessionPoolDouble, resolveRequest, seedJsonInstallation };
