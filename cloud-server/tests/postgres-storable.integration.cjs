'use strict';

// X140 con PostgreSQL real: los valores que rechaza postgres-storable.js son los que no se pueden guardar.
// Usa la base efímera verificada por run-cloud-tests.mjs.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { isStorableIdentity, isStorableText } = require('../postgres-storable');


async function main() {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 2 });
  try {
    await applyMigrations(pool);
    const save = id => pool.query('SELECT $1::jsonb AS payload', [JSON.stringify({ [id]: true })]);
    const code = promise => promise.then(() => null, error => error.code);

    for (const id of ['a\0', 'a\ud800', '\udc00a']) {
      assert.equal(isStorableText(id), false);
      assert.match(String(await code(save(id))), /^22(P02|P05)$/, JSON.stringify(id));
    }
    for (const id of ['install-1', 'ñ 😀 / % "\' \\ \n', '\u0001￿ ', '__proto__', 'x'.repeat(5000)]) {
      assert.equal(isStorableText(id), true);
      const { rows } = await save(id);
      assert.ok(Object.hasOwn(rows[0].payload, id));
    }

    // Texto que no se comprime: supera el límite del índice. Justo en el límite aceptado se puede guardar.
    let index = 0;
    const insert = (email, subject) => {
      index += 1;
      return pool.query(`WITH u AS (INSERT INTO users(id,username,email) VALUES($1,$1,$2) RETURNING id)
        INSERT INTO provider_identities(id,user_id,provider,provider_subject) SELECT $3,id,'google',$4 FROM u`,
      [`usr_${index}`, email, `prv_${index}`, subject]);
    };
    const random = bytes => crypto.randomBytes(bytes).toString('base64').slice(0, bytes);
    for (const [email, id, storable] of [
      [random(2000), 'g-1', true], ['b@example.test', random(2000), true],
      [random(6000), 'g-3', false], ['d@example.test', random(6000), false],
    ]) {
      assert.equal(isStorableIdentity({ id, email, name: null, username: null }), storable);
      assert.equal(await code(insert(email, id)), storable ? null : '54000');
    }
    console.log('postgres-storable: PASS');
  } finally {
    await pool?.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
