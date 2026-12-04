# 0002 · PostgreSQL, única autoridad del plano de control

**Contexto.** El plano de control (identidad, sesiones, cuentas, derechos) tenía dos autoridades: PostgreSQL y archivos JSON, con un camino de rollback a JSON (`exportCurrentPostgresForRollback`, `BEATGALER_JSON_ROLLBACK_EXPORT_SHA256`) que nunca tuvo llamador en producción ni se ejercitó. Producción ya arranca con `BEATGALER_CONTROL_PLANE_AUTHORITY=postgres` y el LAB también.

**Decisión.** PostgreSQL es la única autoridad (D17, decidida por el Director el 2026-11-28; ejecución M7.6b).
- Con PostgreSQL habilitado la variable de autoridad es obligatoria y solo vale `postgres`; no hay valor por defecto.
- `json` existe únicamente sin PostgreSQL y fuera de producción (pruebas de composición y desarrollo local); con `NODE_ENV=production` o con PostgreSQL habilitado es un error.
- Se retiró el rollback a JSON (`postgres-rollback-preparation.js`); la recuperación es restaurar PostgreSQL (D20). El runbook anterior queda marcado como histórico.
- `server.js` decide por la presencia del pool (`authority === 'postgres'` ⇔ pool) en lugar de ternarios de autoridad.

**Consecuencias.**
- Un lanzador que habilite PostgreSQL sin declarar la autoridad deja de arrancar (falla cerrado, intencional).
- Se conservan `legacy-import-plan.js`, `legacy-import-executor.js` y `legacy-exporter.js` (los usan la preparación del cutover, el LAB, producción y la verificación de restauración en CI) y `cutover-snapshot-bundle.js`.
- Pendiente: retirar el modo `json` sin PostgreSQL exige quitar el acceso a archivo de `server-core.js` (M7.5 núcleo, zona de sesión) o mover ~22 pruebas a PostgreSQL efímero; la rama `json` de `catalog/authority.js` es guarda SQL y solo se toca con permiso.
- La restauración de PostgreSQL real y el arranque en producción tras M7.6b no están probados con proveedor real.

**Estado.** Aceptada. Ejecutada M7.6b b0–b3; b4–b6 en espera.

**Fuentes.** `cloud-server/control-plane-authority.js`, `cloud-server/control-plane-cutover-runtime.js`, `cloud-server/server.js`; `BeatGaler-arq/plan-maestro-20261121/ejecucion/DISENO-M7.6b.md`, `REPORTES/M7.6b-b2.md`, `REPORTES/M7.6b-b3.md`; `08-DECISIONES` (D17, X100–X103).

**Sucesión X80-C E6 (2026-12-02, unión 2 · U3a).** El modo `json` y el cutover de arranque ya no existen: `server.js` exige `postgres` (`cloud-authority-boot.js`, `ACCOUNT_AUTHORITY_JSON_RETIRED`) y compone el puerto P9-B. Se borraron `control-plane-authority.js`, `control-plane-cutover-runtime.js`, `control-plane-json-compat.js`, `postgres-auth-multiprocess-compat.js`, `identity-store.js` y los adaptadores `identity-*-json.js`; `BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256` deja de exigirse en el preflight. El resto del texto es histórico.
