'use strict';
// P-4b — Presets de metadatos del Publisher: un documento por biblioteca en PostgreSQL (catalog_publisher_presets), igual en todos los
// dispositivos de la cuenta. Solo texto que escribe el usuario: no es catálogo, no toca beats ni la revisión de la biblioteca.
//  - Guardar exige la versión que el cliente leyó: si otro dispositivo guardó antes, 409 VERSION_CONFLICT y no se pisa nada.
//  - El usuario es el de la sesión; aquí nunca llega un identificador elegido por el cliente.
const { canonicalJson } = require('./authority');
const { CatalogQueryError } = require('./cursor');
const { createLibraryTx } = require('./library-tx');

const PRESET_LIMITS = Object.freeze({ presets: 50, name: 80, title: 500, description: 5000, tags: 500 });
const FIELDS = ['title', 'description', 'tags'];
const invalid = (reason) => new CatalogQueryError('INPUT_INVALID', 400, 'invalid publisher presets', { reason });

/** Valida {nombre: {title, description, tags}} y devuelve solo esos campos. */
function normalizePresets(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('PRESETS_SHAPE');
  const names = Object.keys(input);
  if (names.length > PRESET_LIMITS.presets) throw invalid('TOO_MANY_PRESETS');
  return Object.fromEntries(names.map((name) => {
    if (!name || name !== name.trim() || name.length > PRESET_LIMITS.name || name === '__proto__') throw invalid('PRESET_NAME');
    const value = input[name];
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('PRESET_SHAPE');
    return [name, Object.fromEntries(FIELDS.map((field) => {
      if (typeof value[field] !== 'string' || value[field].length > PRESET_LIMITS[field]) throw invalid(`PRESET_${field.toUpperCase()}`);
      return [field, value[field]];
    }))];
  }));
}

function createPublisherPresets({ pool = null, authority = null } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('createPublisherPresets requires a pool');
  if (!authority || typeof authority.requireLibraryForMutation !== 'function') throw new Error('createPublisherPresets requires the catalog authority');
  const libraryTx = createLibraryTx({ pool, authority, variant: 'publisherPresets' });

  // ---------- GET /catalog/v1/publisher/presets ---------- (sin presets guardados: {} y versión 0)
  async function get({ userId } = {}) {
    return libraryTx.read(userId, async ({ client, uid }) => {
      const row = (await client.query('SELECT presets_text, version::text AS version FROM catalog_publisher_presets WHERE user_id = $1', [uid])).rows[0];
      return row ? { presets: JSON.parse(row.presets_text), version: row.version } : { presets: {}, version: '0' };
    });
  }

  // ---------- PUT /catalog/v1/publisher/presets ---------- (documento entero; la biblioteca queda bloqueada durante la transacción)
  async function put({ userId, era, epoch, presets, expectedVersion } = {}) {
    const next = normalizePresets(presets);
    const expected = String(expectedVersion ?? '');
    if (!/^(0|[1-9][0-9]{0,17})$/.test(expected)) throw invalid('EXPECTED_VERSION');
    return libraryTx.mutate(userId, { era, epoch }, async ({ client, uid }) => {
      const row = (await client.query('SELECT version::text AS version FROM catalog_publisher_presets WHERE user_id = $1', [uid])).rows[0];
      const current = row ? row.version : '0';
      if (current !== expected) throw new CatalogQueryError('VERSION_CONFLICT', 409, 'publisher presets changed on another device', { current_version: current, expected_version: expected });
      const saved = await client.query(`INSERT INTO catalog_publisher_presets(user_id, presets_text) VALUES ($1, $2)
        ON CONFLICT (user_id) DO UPDATE SET presets_text = EXCLUDED.presets_text, version = catalog_publisher_presets.version + 1, updated_at = now()
        RETURNING version::text AS version`, [uid, canonicalJson(next)]);
      return { presets: next, version: saved.rows[0].version };
    });
  }

  return Object.freeze({ get, put });
}

function buildPublisherPresets(options = null) { return options && options.pool && options.authority ? createPublisherPresets(options) : null; }

module.exports = { PRESET_LIMITS, normalizePresets, createPublisherPresets, buildPublisherPresets };
