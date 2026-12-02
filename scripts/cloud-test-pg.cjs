'use strict';

const { createRequire } = require('node:module');
const path = require('node:path');

class LabRefusal extends Error {}

function adminTarget(env, { local = false } = {}) {
  const raw = env.BEATGALER_CLOUD_TEST_ADMIN_URL;
  if (!raw) throw new LabRefusal('se requiere BEATGALER_CLOUD_TEST_ADMIN_URL (PostgreSQL efímero y desechable).');
  let url;
  try { url = new URL(raw); } catch { throw new LabRefusal('BEATGALER_CLOUD_TEST_ADMIN_URL no es una URL válida.'); }
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new LabRefusal('BEATGALER_CLOUD_TEST_ADMIN_URL debe ser postgres://.');
  const hosts = local ? ['127.0.0.1', '[::1]'] : ['127.0.0.1', 'localhost', '[::1]'];
  if (!hosts.includes(url.hostname)) throw new LabRefusal('solo se admite un PostgreSQL efímero en loopback.');
  const port = Number(url.port || 5432);
  // El contenedor desechable de CI conserva la excepción del runner.
  if (port === 5432 && (local || env.CI !== 'true')) throw new LabRefusal('el puerto 5432 está reservado; usa otro puerto para el PostgreSQL efímero.');
  if (local && (!port || !url.username || url.pathname.length < 2 || /[?#]/.test(url.href))) {
    throw new LabRefusal('la URL local requiere usuario y base de administración, sin parámetros ni fragmento.');
  }
  const instanceId = env.BEATGALER_CLOUD_TEST_INSTANCE_ID || '';
  if (!/^bgct-[a-z0-9-]{16,}$/.test(instanceId)) {
    throw new LabRefusal('se requiere BEATGALER_CLOUD_TEST_INSTANCE_ID (^bgct-[a-z0-9-]{16,}$) escrito en el centinela de la instancia efímera.');
  }
  return { url, port, instanceId };
}

function requireCloud(root) {
  return createRequire(path.join(root, 'cloud-server', 'package.json'));
}

async function withAdmin(root, config, fn) {
  const { Client } = requireCloud(root)('pg');
  const client = new Client(config);
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

// La base de administración debe contener exactamente un registro con la identidad esperada.
async function verifySentinel(client, { instanceId }) {
  const exists = await client.query("SELECT to_regclass('bg_test_lab.lab_identity') AS t");
  if (!exists.rows[0]?.t) throw new LabRefusal('la base de administración no tiene el centinela bg_test_lab.lab_identity.');
  const { rows } = await client.query('SELECT instance_id FROM bg_test_lab.lab_identity');
  if (rows.length !== 1 || rows[0].instance_id !== instanceId) {
    throw new LabRefusal('el centinela de la instancia no coincide con BEATGALER_CLOUD_TEST_INSTANCE_ID.');
  }
}

module.exports = { LabRefusal, adminTarget, requireCloud, withAdmin, verifySentinel };
