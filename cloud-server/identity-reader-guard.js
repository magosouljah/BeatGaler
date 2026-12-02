'use strict';

const { getRuntimeEnv } = require('./runtime-env');
const { controlPlaneAuthorityName } = require('./control-plane-authority');
const { INSTALLATION_OPERATIONS, SESSION_OPERATIONS, VAULT_OPERATIONS } = require('./session-authority');

// R1 (M7.5n-n3b): con autoridad PostgreSQL, los lectores de cuentas (http-containment, account-lifecycle) deben recibir el puerto `readIdentity` del cutover; sin él caerían EN SILENCIO a leer el JSON del
// disco. Fallo cerrado al instalar. En modo json (sin PostgreSQL) no cambia nada: el lector sigue con su defecto.
function assertIdentityReaderInjected(component, options, env = getRuntimeEnv()) {
  if (controlPlaneAuthorityName(env) !== 'postgres') return;
  if (typeof options?.readIdentity === 'function') return;
  const error = new Error(`${component} requires readIdentity from the PostgreSQL control-plane cutover (authority=postgres); refusing to fall back to the JSON identity file.`);
  error.code = 'IDENTITY_READER_REQUIRED';
  throw error;
}

// R1 (M7.5n-n4a-r): con autoridad PostgreSQL, el núcleo debe recibir los escritores de identidad del cutover; sin
// ellos, los cambios no llegarían a PostgreSQL y nada lo avisaría. Fallo cerrado al tomar el arranque. En modo json
// (sin PostgreSQL) sigue la ruta síncrona heredada.
function assertIdentityWriterInjected(component, writerName, writer, env = getRuntimeEnv()) {
  if (controlPlaneAuthorityName(env) !== 'postgres') return;
  if (typeof writer === 'function') return;
  const error = new Error(`${component} requires ${writerName} from the PostgreSQL control-plane cutover (authority=postgres); refusing to acknowledge identity writes that would not be persisted.`);
  error.code = 'IDENTITY_WRITER_REQUIRED';
  throw error;
}

// E2-E4: con autoridad PostgreSQL, quien usa sesiones, instalaciones o vaults recibe el puerto de PostgreSQL, completo. Sin
// él, o con el adaptador JSON, los archivos locales decidirían la sesión, el dueño o el vault sin avisar. Fallo cerrado.
function assertSessionAuthorityInjected(component, sessions, env = getRuntimeEnv()) {
  if (controlPlaneAuthorityName(env) !== 'postgres') return;
  const complete = (port, names) => names.every(name => typeof port?.[name] === 'function');
  if (!sessions?.json && complete(sessions, SESSION_OPERATIONS) && complete(sessions.installations, INSTALLATION_OPERATIONS)
    && complete(sessions.vaults, VAULT_OPERATIONS)) return;
  const error = new Error(`${component} requires the PostgreSQL session authority from the control-plane cutover (authority=postgres); refusing to use local sessions.`);
  error.code = 'SESSION_AUTHORITY_REQUIRED';
  throw error;
}

module.exports = { assertIdentityReaderInjected, assertIdentityWriterInjected, assertSessionAuthorityInjected };
