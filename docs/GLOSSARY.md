# Glosario de BeatGaler V1

Cada término indica dónde vive hoy en el código. Decisiones de arquitectura: [docs/adr/](adr/).

## Catálogo y biblioteca

- **Biblioteca** — Catálogo de un usuario, asociado a un vault y a una generación activa (`cloud-server/catalog/authority.js`).
- **Autoridad** — Fuente que determina los metadatos y el estado del catálogo. La autoridad nativa es PostgreSQL (`cloud-server/catalog/authority.js`).
- **Era** — Identificador del contexto de autoridad que las mutaciones versionadas deben presentar (`cloud-server/catalog/authority.js`).
- **Época** — Contador de autoridad que permite rechazar peticiones con contexto obsoleto (`cloud-server/catalog/authority.js`).
- **Generación** — Versión instantánea del catálogo de una biblioteca (`catalog_generations`); la biblioteca apunta a la activa con `active_generation_id` y las generaciones activas están protegidas contra cascadas (`cloud-server/catalog/authority.js`).
- **Beat** — Unidad del catálogo: metadatos, tags, carátula y archivos (audio, PROJECT, portada). Su forma de lectura y de proyección está en `cloud-server/catalog/beat-projection.js`; en el cliente, `src/features/library/catalog/catalogGalleryCards.ts`.
- **Versión** — Valor del beat que el cliente presenta para controlar escrituras concurrentes (`cloud-server/catalog/commands.js`, `cloud-server/catalog/beat-projection.js`).
- **Operación** — Registro durable de una intención del catálogo y de su estado o resultado (`cloud-server/catalog/commands.js`, `cloud-server/catalog/operations.js`).
- **Trabajo / cola** — Unidad de ejecución diferida de `catalog_jobs`, reclamada por el worker con lease y generación de lease (`cloud-server/catalog/operations.js`, `cloud-server/catalog/worker.js`).
- **Transacción de biblioteca** — Envoltorio SQL que aplica la política correspondiente al módulo y a la intención (`cloud-server/catalog/library-tx.js`).
- **Lápida (catálogo)** — Fila de `catalog_tombstones` que se escribe en la misma transacción que pasa un beat a PURGED, para que la salida definitiva del catálogo quede registrada (`cloud-server/catalog/purge.js`).
- **Lápida (cuenta)** — Registro de cuenta eliminada con retención configurable (`BEATGALER_ACCOUNT_TOMBSTONE_RETENTION_DAYS`) que vive en el estado local del host, no en PostgreSQL (`cloud-server/account-lifecycle.js`).
- **Cuarentena** — Estado que registra un conflicto de flush del control-plane y restringe accesos según la intención (`cloud-server/catalog/flush-quarantine.js`, `cloud-server/catalog/library-tx.js`).
- **Cuarentena de flush** — Mecanismo concreto de la cuarentena: las filas de vault en conflicto salen de la transacción del flush y quedan en `control_plane_flush_quarantine`; si el reintento falla o se supera el umbral, el flush entero se detiene con `CONTROL_PLANE_FLUSH_HALTED` (`cloud-server/catalog/flush-quarantine.js`).

## Cliente del catálogo

- **Sesión de importación** — Estado observable de la revisión, progreso, tarjetas provisionales y operaciones pendientes de subida (`src/features/library/catalog/catalogImportSession.ts`).
- **Edición de beat** — Interfaz de guardado, reemplazo o papelera con una lectura compartida del resultado (`src/features/library/catalog/catalogBeatEditor.ts`).
- **Sesión de consulta** — Coordinación de navegación, filtros, facetas e invalidación de Gallery (`src/features/library/catalog/catalogQuerySession.ts`).
- **Enlace de reproducción** — Conexión entre la sesión de reproducción y el motor de `useAudio` (`src/features/library/catalog/catalogPlaybackLink.ts`).

## Transporte de medios (Telegram solo guarda bytes)

- **Vault** — Chat de Telegram que guarda los bytes de la biblioteca de un usuario (`vault_id`, `chat_id`); su asignación persistente está en `cloud-server/direct-vault-assignment.js`.
- **Direct B** — Transporte de medios entre navegador y Telegram mediante una clave MTProto temporal del navegador vinculada por el Cloud (`src/features/library/catalog/catalogDirectPort.ts`, `cloud-server/catalog/direct.js`).
- **Capacidad** — Autorización de duración limitada (por defecto 10 min) que el Cloud emite para una transferencia Direct; se guarda su hash, nunca el valor (`cloud-server/direct-capability-boundary.js`).
- **Clave temporal MTProto** — `temp_auth_key` generada en el navegador y vinculada a una sesión MTProto con `auth.bindTempAuthKey`; nunca se devuelve al Cloud ni se mezcla con la clave permanente, `bot_token` o `api_hash`, que no llegan al navegador (`src/features/cloud/webTransportSession.ts`, `cloud-server/direct-transport-control.js`).
- **MASTER** — Sesión de usuario de Telegram del operador, usada para crear y administrar vaults y tareas internas excepcionales (`cloud-server/direct-transport-control.js`, `cloud-server/TELEGRAM-DIRECT-V5-BOTAPI.md`).
- **MANAGER** — Bot gestor que obtiene mediante la API de bots los tokens de los bots gestionados del pool (`managerBotApiCall` en `cloud-server/direct-transport-control.js`).
- **C7.8** — Regla de integridad que persiste la identidad antes de enviar y reconcilia un envío incierto sin reenviarlo a ciegas (`cloud-server/catalog/direct.js`, `src/features/library/catalog/catalogTransfer.ts`).

## Plano de control y arranque del Cloud

- **Plano de control** — Identidad, sesiones, cuentas, derechos y facturación del Cloud, distinto del catálogo (`cloud-server/postgres-control-plane-runtime.js`, `cloud-server/control-plane-cutover-runtime.js`).
- **Autoridad del plano de control** — Fuente de verdad del plano de control: PostgreSQL con `BEATGALER_CONTROL_PLANE_AUTHORITY=postgres`; `json` solo existe sin PostgreSQL y fuera de producción (`cloud-server/control-plane-authority.js`; ADR-0002).
- **Cutover** — Preparación de arranque de la autoridad PostgreSQL: exige el marcador `control_plane_cutovers` en READY y el SHA-256 del snapshot (`BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256`) (`cloud-server/control-plane-cutover-runtime.js`).
- **Almacén de identidad (identity-store)** — Índice en memoria de usuarios y sesiones (`IdentitySnapshot`) cargado una vez desde PostgreSQL por proceso (`cloud-server/identity-store.js`; ADR-0004).
- **Alta pendiente** — Registro de cuentas que se completa tras verificación y se monta siempre desde `server.js`; sustituye al alta clásica de `server-core.js`, que ya no se alcanza en producción (`cloud-server/pending-signup-boundary.js`, `cloud-server/pending-signup-service.js`).
- **Contexto de arranque (cloud-boot)** — Traspaso explícito por instancia de `server.js` a `server-core.js`: guardas de rutas y servicios del catálogo, consumido una sola vez; en producción su ausencia o la de una de las 11 entradas exigidas detiene el arranque (`cloud-server/cloud-boot.js`; ADR-0003).
- **Guarda de proceso único** — Advisory lock de PostgreSQL (clave `0x424753434c4f5544`) que impide dos procesos Cloud sobre la misma autoridad (`cloud-server/single-cloud-guard.js`; ADR-0004).
