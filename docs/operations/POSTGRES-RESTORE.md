# Restauración de PostgreSQL (RDS) — procedimiento y huecos (D20)

**Estado:** documenta lo que el repositorio implementa **hoy**. Nada de esto se ha ejecutado contra producción para este documento. Cada paso lleva su fuente (`archivo:línea`) o la marca **NO VERIFICADO** (= requiere confirmación del propietario en AWS). No se usan valores de secretos ni nombres de recursos que no estén en el repo.

## 1. Alcance

| Se restaura | NO se restaura |
|---|---|
| Catálogo, cuentas, bibliotecas, versiones, referencias, operaciones y journal de purga que viven en PostgreSQL (`deploy/backup/README.md:9`). | **Bytes de audio, portadas, WAV, PROJECT y MAIN**: viven solo en Telegram; el backup SQL no los cubre y no existe segunda copia (`deploy/backup/README.md:10`; `CLAUDE.md` §7; `PENDIENTES-POST-LIVE-2026-11-20.md:9`). |
| | **Estado local del servidor (D19)**: `/var/lib/beatgaler/state` (`DEPLOY-AWS.md:11`; archivos en `deploy/aws/activate-release.sh:78`: `cloud-data.json`, `accounts-data.json`, `account-lifecycle-state.json`, `session-security-state.json`, `authz-session-bindings.json`) y `/var/lib/beatgaler/runtime` (pool, MASTER, vaults). Restaurar solo SQL puede revivir cuentas borradas, contraseñas antiguas y sesiones revocadas (`08-DECISIONES-PROPIETARIO.md` D19, en `BeatGaler-arq/plan-maestro-20261121/`). Que estén o no en algún respaldo: **NO VERIFICADO** (D19 exige comprobar instantáneas del disco; operación AWS, A5). |
| | Journal externo de eliminación física (`BEATGALER_CATALOG_JOURNAL_DIR`): **no configurado en producción** (`DEPLOY-AWS.md:44`). |

No hay vuelta a INDEX ni a JSON: la recuperación es solo restaurar PostgreSQL (`TASK-5.2-PRODUCTIVE-CUTOVER-RUNBOOK.md:111`).

## 2. Vías de restauración

**Vía A — backup lógico en S3 (la única con código y evidencia en el repo).**
- Backup diario 03:15 UTC: `beatgaler-pg-backup.service/timer` → `scripts/backup/pg-runtime-env.py` → `pg-backup-s3-kms.sh` (`pg_dump -Fc` con snapshot MVCC, manifiesto con recuentos, SSE-KMS) (`deploy/backup/systemd/beatgaler-pg-backup.service:15`; `scripts/backup/pg-backup-s3-kms.sh:12-18`; `CIERRE-LIVE-2026-11-20.md:66`).
- Restore: `pg-restore-s3-kms.sh` a una base **nueva** `beatgaler_restore_*` (`scripts/backup/pg-restore-s3-kms.sh:8,30-35`).
- Evidencia: restore aislado PASS del backup del 19-nov (legacy); **el último dump nativo no se ha restaurado** (`PENDIENTES-POST-LIVE-2026-11-20.md:13`; `CIERRE-LIVE-2026-11-20.md:68`).

**Vía B — RDS PITR o snapshot a una instancia NUEVA.** El contrato AWS lo exige (cifrado, WAL/PITR, retención, restore independiente, RPO ≤ 15 min, RTO ≤ 2 h) (`TASK-5.2-AWS-PRODUCTION-CONTRACT.md:143-153`) pero **no hay evidencia en el repo de que esté configurado ni probado**. Todo paso de esta vía es **NO VERIFICADO**.

## 3. Prerrequisitos y permisos

1. Congelar escrituras: parar `beatgaler-cloud` y `beatgaler-catalog-worker` (`DEPLOY-AWS.md:7,31`) antes de cortar. Parar el timer de backup durante la operación (nombre en `CIERRE-LIVE-2026-11-20.md:79`).
2. Credenciales AWS de **lectura** del bucket de backups (política *Reader*, distinta de la de escritura) (`deploy/backup/README.md:22,37`). Frase de cifrado no aplica a la variante S3-KMS (cifra SSE-KMS); sí a `pg-restore.sh` (`BACKUP_PASSPHRASE_FILE`, `scripts/backup/pg-restore.sh:14`). Dónde guarda hoy el propietario la frase: **NO VERIFICADO**.
3. Host con `psql`, `pg_restore`, `aws`, Python 3 y el repo en el SHA desplegado (`deploy/backup/systemd/README.md:7`). Ejecutar con **PG de destino desechable**, nunca el 5432 local ni un clúster de desarrollo (`CLAUDE.md` §6).
4. Instancia/endpoint de destino y su secreto: **NO VERIFICADO — requiere confirmación del propietario en AWS**.
5. Autorización explícita del propietario (A5): toda operación sobre AWS/producción es caso a caso (`PROMPT-EJECUCION.md:29`).

## 4. Pasos (vía A: dump S3 → base nueva)

1. Elegir `BACKUP_ID` (`bk-…`): listar el prefijo del bucket y comprobar que existen los tres objetos `.dump`, `.manifest.json`, `.manifest.json.sha256` (`deploy/backup/systemd/README.md:8`). Nombre del bucket: está en `CIERRE-LIVE-2026-11-20.md:64`; no se repite aquí.
2. Ejecutar el restore con la identidad de restauración: `BACKUP_SOURCE=s3://BUCKET/ python3 scripts/backup/pg-runtime-env.py --restore <BACKUP_ID> beatgaler_restore_<sufijo>` (`scripts/backup/pg-runtime-env.py:42-47`). Ojo: esa utilidad toma el host/credencial del **Cloud en ejecución** (`pg-runtime-env.py:11-15`), es decir, crea la base restaurada **dentro de la misma instancia RDS de producción**, no en una nueva. Para una instancia nueva hay que exportar `PGHOST/PGUSER/PGPASSWORD` propios y llamar directamente a `pg-restore-s3-kms.sh` (`systemd/README.md:9`). Ese uso: **NO VERIFICADO**.
3. El script verifica solo: SHA del volcado, `pg_restore --list`, recuentos de usuarios, vaults, `library_beats`, migraciones y tablas, y los recuentos del catálogo nativo (`pg-restore-s3-kms.sh:28-73`). Éxito = `RESTORE_VERIFIED` y `RESTORE_NATIVE_CATALOG_VERIFIED`; cualquier otra salida deja la base aislada para revisión (códigos 4-7). El dump va con `--no-owner --no-acl` (`pg-restore-s3-kms.sh:35`): **no restaura roles ni permisos**.
4. Verificación adicional antes de cortar (manual, **NO VERIFICADO** en producción): que `max(version)` de `schema_migrations` coincide con las migraciones del SHA desplegado (un binario más viejo que la base no arranca, `cloud-server/postgres-migrations.js:262`); que existe `catalog_native_activation` (si no, el restore es anterior a la activación: STOP-DATA, `cloud-server/catalog/backup.js:165`); que el rol de runtime del catálogo existe y tiene permisos sobre la base restaurada (el rol `beatgaler_catalog_rt` figura en `ESTADO-PRODUCCION-2026-11-19.md:32-33`; cómo se re-otorgan los permisos no está en el repo).
5. `cloud-server/tests/postgres-restore.verify.cjs` **no aplica a producción**: es el simulacro de CI sobre un volcado sintético del plano de control (`.github/workflows/web-cloud-extended.yml`), no verifica el catálogo nativo y no se puede apuntar a RDS real (`RESTORE_DATABASE_URL`, `postgres-restore.verify.cjs:10`).
6. Postura HELD obligatoria: `DATABASE_URL_ADOPT=<url de la base restaurada> node scripts/backup/adopt-restored.cjs <BACKUP_ID> <sha256 del .manifest.json>` (`scripts/backup/adopt-restored.cjs:3,12`). Sube la época de todas las bibliotecas, activa `restore_hold`, revoca capacidades/concesiones y deja una corrida `HELD` (`cloud-server/catalog/backup.js:149-152,164-177`). Exige que el nombre de la base contenga `restore` (`adopt-restored.cjs:14`). `pg-restore-s3-kms.sh` **no** lo invoca; `pg-restore.sh:56-58` sí lo prevé.

## 5. Corte de la aplicación

El Cloud y el worker obtienen `DATABASE_URL` en cada arranque desde Secrets Manager (`beatgaler/prod/postgres`, campos `username/host/port/password`) con la base fija `/postgres` (`deploy/aws/beatgaler-start.sh:33-40`), y la credencial del rol de catálogo desde `catalog-runtime-db.env` por `LoadCredential` (`beatgaler-start.sh:8,52-53`). Cambiar de destino significa cambiar **uno** de:
- el campo `host` del secreto (si la restauración es una instancia nueva con la base `postgres` restaurada), o
- el nombre de base de la URL en `beatgaler-start.sh` (es un archivo versionado: cambio de código vía git → `scripts/aws/deploy.sh`, `DEPLOY-AWS.md:3,14`).

Y la credencial de `catalog-runtime-db.env` si el rol/host difiere. Qué opción adopta el propietario y cómo se renombra `beatgaler_restore_*` a la base que usa la app: **NO VERIFICADO — requiere confirmación del propietario en AWS**. Reiniciar `beatgaler-cloud` y `beatgaler-catalog-worker` (`DEPLOY-AWS.md:31`) y exigir `/readyz` con `sourceSha` correcto (`DEPLOY-AWS.md:24`). Con `restore_hold` activo las mutaciones de borrado y los jobs quedan retenidos (`catalog/purge.js:58,157`).

## 6. Reconciliación (antes de abrir el tráfico completo)

1. **Estado local (D19):** si `/var/lib/beatgaler/state` no se restaura a una fecha coherente con el dump, revisar a mano cuentas borradas, contraseñas y sesiones antes de reabrir. Procedimiento: **NO VERIFICADO** (D19 pendiente de comprobar en AWS).
2. **Bytes en Telegram:** `DATABASE_URL_VERIFY=… TELEGRAM_API_ID=… TELEGRAM_API_HASH=… node scripts/backup/verify-bytes.cjs --restore-id <id>` (`scripts/backup/verify-bytes.cjs:5-6`) compara SHA-256 de cada parte con el proveedor y registra `BYTES_MISSING/BYTES_MISMATCH`. Herramienta de operador, solo lectura, **nunca ejecutada contra Telegram real** (`verify-bytes.cjs:6-7`); requiere A3 y credenciales del pool de bots.
3. **Journal y cierre de la corrida:** `reconcileRestore` / `finalizeRestore` (`cloud-server/catalog/backup.js:316-332`) llevan la corrida a `RECONCILED`, que `releaseRestoreHold` exige (`backup.js:335-339`). **No tienen CLI ni llamador de runtime** (N21, `01-DIAGNOSTICO-3f009a7.md:87`): hoy solo se ejecutarían con un script ad hoc. Además `releaseRestoreHold` requiere journal de borrado (`catalog/purge.js:423`) y el journal no está configurado en producción. **Cómo se libera `restore_hold` en producción: NO VERIFICADO / decisión pendiente del propietario (D20).**
4. Nunca reenviar archivos a ciegas ni borrar mensajes/medios en Telegram durante la reconciliación (`CIERRE-LIVE-2026-11-20.md:67`; `CLAUDE.md` §7).

## 7. Vuelta atrás

- La base de producción original **no se toca** (la restauración crea una base/instancia nueva; `pg-restore-s3-kms.sh:30-33`). Revertir el corte = devolver el campo `host`/nombre de base al valor anterior y reiniciar Cloud y worker (`beatgaler-start.sh:33-40`; `DEPLOY-AWS.md:31`). Las escrituras hechas en la base restaurada tras el corte no vuelven solas: exigen otro backup/restore. No hay vuelta a JSON ni INDEX.
- Si el restore falla, `pg_restore --exit-on-error` deja la base aislada para revisión (`pg-restore-s3-kms.sh:35-36`); `pg-restore.sh:33` en cambio la elimina.
- Una restauración con `adopt-restored` sube la época: no se puede deshacer; repetir `adopt` sobre el mismo backup devuelve `ALREADY_ADOPTED` (`backup.js:172`).

## 8. Resumen de pasos NO VERIFICADOS

Vía B completa (PITR/snapshot RDS); destino en instancia nueva con `pg-restore-s3-kms.sh`; frase/custodia; permisos del rol `beatgaler_catalog_rt` tras `--no-acl`; renombrado de la base restaurada y cambio de secreto/`/postgres` (§5); estado local D19; verify-bytes contra Telegram real; liberación de `restore_hold` sin journal (§6.3); restore del último dump nativo (no ensayado); RPO/RTO medidos (el simulacro de 500 beats, `deploy/backup/README.md:31`, no es prueba de producción).

## Nota de sucesión — X80-C E6 (2026-12-02, unión 2 · U3a)

Las cuentas ya no tienen archivos en `STATE_DIR`: `accounts-data.json`, `authz-session-bindings.json` y `session-security-state.json` no se leen ni se escriben (lo comprueba `cloud-server/tests/state-dir-account-writes.test.cjs` sobre el `server.js` real). Restaurar PostgreSQL restaura cuentas, sesiones y revocaciones; los archivos antiguos que queden en el disco no son autoridad. La línea D19 anterior describe la versión previa.

## 9. Simulacro de predespliegue en laboratorio (2026-12-03)

Reproducible con `node scripts/drill/predeploy-drill.cjs [--old fec598e] [--port 5180] [--beats 24] [--dir <carpeta>] [--keep]` (orquestador) y `scripts/drill/drill-cloud.cjs` (un proceso Cloud de cualquiera de las dos versiones con Telegram FALSO). Solo usa el PostgreSQL efímero `127.0.0.1:54329` (centinela `bg_test_lab.lab_identity`), toma `heavy.lock`, crea `bgct_drill_*_<id>` y las borra al terminar (salvo `--keep`). Cada paso queda en `<carpeta>/run-<id>/result.json` y los registros de cada Cloud en `cloud-*.log`.

**Versión de partida (supuesto documentado):** `fec598e` = la que producción ejecutaba el 2026-12-01 según el registro de trabajo del propietario. `d987597` (último `main` antes de la limpieza) solo cambia dos archivos de la landing Web: el Cloud y el esquema son idénticos (migraciones `0001`–`0042`). El SHA exacto de producción **no** se ha leído de `/readyz` para este simulacro.

### 9.1 VERIFICADO EN LABORATORIO (2026-12-03, ejecución final `run-202612040409_f9f9`, `result.ok = true`)

| Paso | Qué se hizo | Resultado |
|---|---|---|
| Producción simulada | Código de `fec598e` (git archive + `npm ci`): migraciones `0001`–`0042`; corte JSON→PostgreSQL de `accounts-data.json`/`cloud-data.json` en formato antiguo (2 cuentas scrypt, 1 Google con tokens cifrados, 1 sesión); activación nativa; 2 bibliotecas; 24 beats sembrados por el flujo real (operación → ticket → envío → recibo → verify → commit), 3 ediciones, 4 a la papelera y 1 restaurado | 21 ACTIVE + 3 TRASH, 32 versiones de archivo, 31 etiquetas, 7 beats con versión > 1; login por HTTP de las 2 cuentas 200; API: 21 beats, 3 en papelera, 12 facetas de etiqueta |
| Huella antes | Recuento + md5 de todas las filas de las 90 tablas | 721 filas |
| Backup | `scripts/backup/pg-backup.sh` real (`pg_dump -Fc` con snapshot MVCC, manifiesto, AES-256 + PBKDF2) a `file://` | `backup OK … mode=native` (≈383 KB) |
| Despliegue FALLIDO | Versión nueva sobre la base 0042 con una sesión ajena bloqueando `pending_signups`: preflight P7 READY, `0043`–`0046` aplicadas y `0047` falla por `lock_timeout` | El Cloud nuevo sale con código 1 sin escuchar; la base queda en `0046`; el Cloud **anterior** se niega con `CATALOG_SCHEMA_AHEAD (0043, 0044, 0045, 0046)`. **Ninguna versión arranca** |
| Recuperación | `pg-restore.sh` a una base NUEVA (verifica contra el manifiesto) → huella → `adopt-restored.cjs` → Cloud anterior | Verificación del manifiesto ok; 90/90 tablas iguales y digest igual; adopt `HELD`, época +1 en 2 bibliotecas; login 200 de las 2 cuentas, 21 beats + 3 en papelera, mismo hash del listado que antes |
| Despliegue correcto | Reintento de la versión nueva sobre la base original, sin el bloqueo | `0047` aplicada y Cloud escuchando en ~2 s; con las columnas antiguas, 89/90 tablas idénticas (solo cambia `schema_migrations`: 42 → 47 filas); 6 tablas nuevas; login por correo de las 2 cuentas migradas 200; biblioteca idéntica (21/3, mismo hash del listado y mismo checksum de filas); `STATE_DIR` sin escrituras |
| Backup y restore de la versión nueva | `pg-backup.sh` → `pg-restore.sh` → huella → `adopt-restored.cjs` → Cloud nuevo restaurado | 96/96 tablas iguales; adopt `HELD`; login 200 de las 2 cuentas; 21 beats + 3 en papelera |

**Defecto real encontrado y corregido:** la versión nueva **no arrancaba sobre una base 0042** (la de producción). El preflight P7 lee `account_tombstones` (0043) y `vault_creations` (0046) antes de migrar: `relation "account_tombstones" does not exist` y el Cloud se detenía. Corrección en `cloud-server/account-preflight-reader.js`: una tabla que crea una migración **pendiente** y que aún no existe se lee como vacía; si la migración ya está aplicada y falta su tabla, la lectura sigue fallando cerrada. La prueba `cloud-server/tests/account-preflight-reader.integration.cjs` falla sin el arreglo y pasa con él.

**Conclusiones operativas:**
1. Si `0047` falla, `0043`–`0046` ya quedaron aplicadas y el binario anterior no arranca. Solo hay dos salidas: corregir la causa y **reintentar hacia delante** (probado) o **restaurar el backup previo en una base nueva** y volver al binario anterior (probado). Borrar filas de `schema_migrations` a mano no se ha probado y no se recomienda.
2. El backup previo al despliegue es obligatorio y el restore verifica el manifiesto.
3. Antes de desplegar, parar el Cloud y el worker antiguos. Si sigue abierta alguna sesión que retenga tablas de cuentas, `0047` falla por `lock_timeout` (5 s), como en el simulacro.
4. Una sesión importada del JSON antiguo sigue siendo válida en la versión nueva (las sesiones viven en PostgreSQL). Si se quieren cerrar todas al publicar, hay que hacerlo expresamente (`DEPLOY-AWS.md`, «Cierre de todas las sesiones»).
5. Tras `adopt-restored`, las bibliotecas quedan en `restore_hold`. En el simulacro las dos ya lo tenían antes: `restore_hold` vale `true` por defecto desde 0026. La liberación sigue sin CLI (§6.3).

### 9.2 Lo que el laboratorio NO prueba
- `pg-backup-s3-kms.sh` / `pg-restore-s3-kms.sh`: no se ejecutaron. Se usó la variante `file://` cifrada con frase, que comparte con ellas el núcleo `pg_dump -Fc` y el manifiesto. Quedan sin probar la subida y bajada S3, SSE-KMS, `pg-runtime-env.py`, la unidad systemd y el timer.
- Roles y permisos: todas las bases las usó el superusuario del laboratorio. No se probó `beatgaler_catalog_rt` ni la falta de permisos tras `--no-acl`.
- Telegram, MASTER y bots gestionados: todo con dobles. Los bytes de los medios no forman parte del backup. `verify-bytes.cjs` no se ejecutó.
- Tamaño: 24 beats y 2 cuentas. No mide el RPO/RTO de producción.

### 9.3 PENDIENTE EN AWS (requiere autorización del propietario)
- Leer el SHA real de producción (`/readyz.sourceSha`) y confirmar `max(version) = 0042` en RDS (solo lectura).
- Snapshot manual de RDS antes de `0047` (la retención automática es de 1 día) y backup S3-KMS del mismo momento. Restaurar al menos uno de los dos en una instancia o base **nueva** y verificarlo antes del corte.
- RDS PITR y snapshot (vía B, §2), permisos IAM de lectura y escritura del bucket, KMS.
- Estado de EC2 (`/var/lib/beatgaler/state` y `runtime`) y su copia (D19).
- Re-otorgar permisos a `beatgaler_catalog_rt` tras un restore, y el corte de `DATABASE_URL`/secreto (§5).
- Desplegar con Cloud y worker antiguos parados: `activate-release.sh` ya no hace rollback automático; ante un fallo, aplicar 9.1-1.
