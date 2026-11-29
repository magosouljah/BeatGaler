'use strict';

const { getRuntimeEnv } = require('./runtime-env');
const { controlPlaneAuthorityName } = require('./control-plane-authority');

// R1 (M7.5n-n3b): con autoridad PostgreSQL, los lectores de identidad (session-security, http-containment,
// account-lifecycle) deben recibir el puerto `readIdentity` del cutover; sin él caerían EN SILENCIO a leer el JSON del
// disco. Fallo cerrado al instalar. En modo json (sin PostgreSQL) no cambia nada: el lector sigue con su defecto.
function assertIdentityReaderInjected(component, options, env = getRuntimeEnv()) {
  if (controlPlaneAuthorityName(env) !== 'postgres') return;
  if (typeof options?.readIdentity === 'function') return;
  const error = new Error(`${component} requires readIdentity from the PostgreSQL control-plane cutover (authority=postgres); refusing to fall back to the JSON identity file.`);
  error.code = 'IDENTITY_READER_REQUIRED';
  throw error;
}

module.exports = { assertIdentityReaderInjected };
