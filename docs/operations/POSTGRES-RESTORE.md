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
