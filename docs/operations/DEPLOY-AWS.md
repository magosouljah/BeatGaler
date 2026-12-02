# Despliegue AWS reproducible (V1)

**Regla:** Web y Cloud salen del **mismo commit de `main`** (el script se niega desde otra rama). Nunca se edita código en el host. Todo cambio pasa por git → `scripts/aws/deploy.sh`.

## Topología de producción

- EC2 `i-0053e156e4646e799` (`galer-cloud-prod`, us-east-2), nginx + `beatgaler-cloud.service` + `beatgaler-catalog-worker.service`.
- RDS PostgreSQL 18 `galer-cloud-prod`; credenciales en Secrets Manager (`beatgaler/prod/postgres`).
- Cloud: `/home/ec2-user/BeatGaler-releases/<sha12>/` (inmutable, `RELEASE_SHA`), activa = symlink `current`.
- Web: `/var/www/beatgaler-web/releases/<sha12>/` (con `.well-known/source-sha.txt`), activa = symlink `current`.
- **Estado persistente** (sesiones, vínculos de instalación, snapshots JSON, ciclo de vida, diagnóstico Direct): `/var/lib/beatgaler/state` (`BEATGALER_STATE_DIR`). Transporte (pool, MASTER, vaults): `/var/lib/beatgaler/runtime`. Ninguno vive dentro de una release.
- Arranque: `/usr/local/bin/beatgaler-start cloud|worker`, instalado desde `deploy/aws/beatgaler-start.sh` del SHA activo. Sin secretos en el script: los lee de `/etc/beatgaler-direct.env`, `/etc/beatgaler-production.env`, `/etc/beatgaler-oauth.env`, Secrets Manager y `LoadCredential`.

## Un solo Cloud por autoridad PostgreSQL (M7.4d)

- **Invariante:** un único proceso Cloud por autoridad PostgreSQL. Lo impone `cloud-server/single-cloud-guard.js`: advisory lock `0x424753434c4f5544` en un cliente dedicado, tomado antes de escuchar. Un segundo Cloud reintenta 30 s y sale con `STOP-ENV CLOUD_AUTHORITY_ALREADY_HELD`; si el Cloud pierde el lock (cae la conexión) drena y sale con código 1. El worker (`beatgaler-catalog-worker`) no lo toma.
- **Nota operativa:** el SQL de identidad hecho fuera del Cloud (SQL manual, `native-cli --reset`) con el Cloud vivo **no se ve hasta reiniciarlo** (el almacén de identidad es por proceso). Con dos procesos la contraseña antigua seguiría valiendo en el que no la cambió (X87/X110); por eso existe la guarda. X87 queda **acotada**, no cerrada: la solución completa (lectura por fila) es M7.5n-n5.
- **Requisitos para DESPLEGAR la guarda (NO VERIFICADOS; los confirma el propietario):**
  1. `Restart=` en `beatgaler-cloud.service` (unidad no versionada). Sin él, al perder el lock el Cloud queda caído.
  2. Confirmar por lectura en el host (A5) que corre un solo Cloud y que la base no la comparte otro entorno: `systemctl cat beatgaler-cloud beatgaler-catalog-worker`, `pgrep -fa 'cloud-server/server.js'`, `nginx -T` (upstream/`proxy_pass`).
  3. Comportamiento ante failover o reinicio de RDS: el Cloud sale y systemd lo reinicia.

## Presupuesto de conexiones PostgreSQL

- `BEATGALER_POSTGRES_EXTERNAL_WAIT_POOL_MAX` limita las sesiones que esperan a Polar o Telegram (entero 1–100, por defecto 3). La adquisición usa `BEATGALER_POSTGRES_CONNECT_TIMEOUT_MS`.
- Cloud con autoridad PostgreSQL: `BEATGALER_POSTGRES_POOL_MAX` + espera externa + 1 del cerrojo (14 por defecto). Worker de catálogo: solo el pool principal (10 por defecto). Ambos suman 24 por defecto.
- Por CLI adicional: conciliación 10 + espera, reparación Direct 3 + espera, sandbox e2e 6 + espera, daily 6 + espera + 1, failed-renewal 8 + espera + 1, daily-repair 10. Sumar también las conexiones administrativas que coincidan.
- El límite efectivo de RDS y la reserva administrativa siguen **NO VERIFICADOS**.

## Desplegar

```bash
aws login                      # sesión AWS válida
git push origin <rama>         # el SHA debe estar publicado
bash scripts/aws/deploy.sh
```

El script: comprueba árbol versionado limpio y push → `VITE_CATALOG_API_ENABLED=true npm run build:web` + `source-sha.txt` → `git archive` del Cloud → S3 (`beatgaler-deploy-…/releases/<sha>/`) → URLs prefirmadas (1 h) → SSM ejecuta `deploy/aws/activate-release.sh` de ese SHA.

`activate-release.sh`: verifica SHA-256 de artefactos; crea las releases (reutiliza `node_modules` si el lock es idéntico); respalda scripts/unidades en `/home/ec2-user/beatgaler-backups/activate-*`; la primera vez migra el estado a `/var/lib/beatgaler/state` y extrae X OAuth/MASTER a `/etc/beatgaler-oauth.env` sin imprimirlos; cambia symlinks atómicamente; arranca y exige `/readyz` con `sourceSha` = SHA y `source-sha.txt` = SHA. **Si algo falla, rollback automático** (symlinks + unidades anteriores). Nunca borra releases antiguas.

## Rollback manual

```bash
ln -sfn /home/ec2-user/BeatGaler-releases/<sha12-anterior> /home/ec2-user/BeatGaler-releases/current.tmp && mv -T …/current.tmp …/current
ln -sfn /var/www/beatgaler-web/releases/<sha12-anterior> /var/www/beatgaler-web/current.tmp && mv -T …/current.tmp …/current
systemctl restart beatgaler-cloud beatgaler-catalog-worker
```

**Migraciones y vuelta atrás.** El Cloud aplica las migraciones nuevas al arrancar. Un binario anterior se niega a arrancar (Cloud y worker) si la base tiene migraciones que no conoce (`CATALOG_SCHEMA_AHEAD`, `cloud-server/postgres-migrations.js:263-271`), y eso incluye el rollback automático de `activate-release.sh`. Antes de desplegar un SHA que añade migraciones (p. ej. `0043_account_tombstones.sql`, X111), hacer el respaldo SQL y decidir el procedimiento de vuelta atrás. Volver a un SHA sin esa migración exige retirar su fila de `schema_migrations`; la tabla aditiva puede quedarse, porque el código anterior no la usa. Esa operación es manual, sobre la base de producción, y necesita autorización del propietario.

## Flags efectivos (catálogo)

| Flag | LOCAL (LAB real3) | AWS |
|---|---|---|
| `BEATGALER_CATALOG_NATIVE_ENABLED` | true | true |
| `BEATGALER_CATALOG_DIRECT_ENABLED` | true | true |
| `BEATGALER_CATALOG_PREFIX_PACKS_ENABLED` | true | true |
| `BEATGALER_CATALOG_GATEWAY_ENABLED` | real preload (sandbox) | true |
| `BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED` | — | true (bots reutilizados sin rotar; **no** es G2 PASS) |
| `BEATGALER_CATALOG_DIRECT_PREWARM_BOTS` | 3 (por defecto) | 1 |
| `BEATGALER_CATALOG_JOURNAL_DIR` (eliminación física) | — | **no configurado** (deshabilitada a propósito) |
| Pool de bots | Bot20 `managed:false` | Bot01–03 gestionados por MANAGER (`getManagedBotToken`) |

## Creación de grupos de Telegram

- `BEATGALER_VAULT_CREATION` abre o cierra **solo la creación** del grupo privado de cada cuenta. Solo `open` la abre. Sin valor, o con cualquier otro, está **cerrada**, y el Cloud lo avisa al arrancar (`[storage] vault creation is closed`). Esa línea no aparece si está abierta: para comprobar el estado se usa la de `[control-plane]`. Se lee al arrancar, así que cada cambio exige reiniciar el Cloud. No hay ninguna ruta HTTP para cambiarla.
- Cerrada, las cuentas con grupo funcionan igual, y si la búsqueda en Telegram encuentra un grupo existente, se asigna. Una cuenta nueva no termina su alta ni su primer inicio de sesión: recibe un error temporal y puede reintentar.
- **Comprobar el estado efectivo en cada despliegue y reinicio.** `/readyz` no lo muestra: puede responder bien con la creación cerrada. Cada proceso Cloud escribe al arrancar una línea `[control-plane] … vault-creation=open` o `vault-creation=closed`, sin secretos. Comparar la de **cada proceso Cloud en marcha** (PID y hora de arranque actuales, no una línea antigua) con el estado previsto. Si falta una línea, es anterior al arranque o no coincide, el despliegue no está comprobado. Cambiar la variable o reiniciar un proceso **no cierra los demás**. El worker del catálogo no crea grupos.
- **Si sigue cerrada:** ninguna cuenta sin grupo puede crear uno. Las altas quedan pendientes de reintento, y el primer inicio de sesión de esas cuentas devuelve un error temporal, aunque `/readyz` esté bien. No hay que abrirla solo para que un despliegue parezca completo.
- **Restauración** (copia lógica o completa, también de un punto anterior). La copia lógica **no incluye** `vault_creations`, y una copia completa antigua puede haber perdido intentos posteriores. Sin ellos, una cuenta podría recibir un segundo grupo:
  1. Parar **todos los escritores**: cada Cloud, el worker, los CLI y cualquier proceso manual. Confirmar que han salido.
  2. Quitar `open` de todas las configuraciones **antes** de restaurar y arrancar.
  3. Arrancar cerrado y comprobar `vault-creation=closed` en todos los procesos Cloud.
  4. No abrir hasta terminar un inventario documentado, hecho con los escritores parados. Debe cotejar los intentos de `vault_creations` con el respaldo, el ledger de altas y los grupos de MASTER (unión de carpetas). Incluye los intentos sin chat o sin usuario, los marcadores duplicados y los chats retirados.
  5. Si un caso no es concluyente, **la creación sigue cerrada**. Una búsqueda vacía no prueba que el grupo no exista.
- **Primera apertura o reapertura:** exige ese mismo inventario y autorización. **E8 debe fijar y ensayar este procedimiento; hasta entonces no se puede usar en producción ni abrir la creación.** Nunca borrar a mano filas de `vault_creations` ni grupos.
- Si el log repite `a vault creation attempt is still unresolved`, hay una cuenta con un intento sin resolver: hay que buscar su grupo, no crear otro.

## Restauración de PostgreSQL

Procedimiento, alcance y pasos pendientes de verificar: [POSTGRES-RESTORE.md](POSTGRES-RESTORE.md).
