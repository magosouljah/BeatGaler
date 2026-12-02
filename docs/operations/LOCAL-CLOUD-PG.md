# Cloud local con PostgreSQL desechable

Usa un checkout limpio con las dependencias de `cloud-server` instaladas. En una consola con entorno limpio, el integrador define `BEATGALER_CLOUD_TEST_ADMIN_URL` con la URL de administración del laboratorio y `BEATGALER_CLOUD_TEST_INSTANCE_ID` con su identificador `bgct-…`. La base de administración debe contener exactamente una fila con ese identificador en `bg_test_lab.lab_identity(instance_id)`.

La URL lleva usuario, base de administración y puerto explícito distinto de 5432. Usa `127.0.0.1` o `[::1]`, sin parámetros ni fragmento. Si el laboratorio exige contraseña, inclúyela en la URL mediante el entorno seguro del laboratorio.

```powershell
node scripts/local-cloud-pg.cjs --port 4140
```

Con `--port 0` (predeterminado), el sistema asigna un puerto HTTP. Si el puerto solicitado está ocupado, el lanzador se detiene antes de crear la base y el directorio. Cuando su proceso hijo ya escucha, el lanzador imprime `ready url=http://127.0.0.1:<puerto>`. Consulta `/readyz` en esa URL para comprobar Cloud y su conexión a PostgreSQL. El lanzador prepara una base nueva y su estado en un subdirectorio temporal propio. `--state-parent DIR` elige un padre existente fuera del checkout. El alta pública y los proveedores reales están desactivados. El arranque usa el plano de control vigente.

El lanzador se detiene si stdin está cerrado al arrancar (por ejemplo, con `< NUL` o `</dev/null`) e imprime `stopped reason=stdin-closed`. Para ejecutarlo sin consola, redirige stdin a una tubería y mantén abierto su extremo de escritura mientras uses Cloud.

En consola, pulsa Ctrl+C. El lanzador también acepta SIGINT, SIGTERM y SIGBREAK donde el sistema los entrega. Desde una tubería, escribe una línea `stop` seguida de un salto de línea o cierra su extremo de escritura (EOF). Tras cerrar Cloud y limpiar la base y el estado, el lanzador imprime `stopped reason=stop`, `stopped reason=eof` o `stopped reason=signal` y sale con código 0. `--keep` conserva ambos tras un arranque correcto y una parada ordenada.

Tras un cierre forzado, comprueba que el hijo haya terminado. Conéctate a la base de administración del mismo laboratorio y sustituye `bgct_…` por el nombre exacto de `pg_database_path`, quitando la barra inicial. Ejecuta `DROP DATABASE IF EXISTS "bgct_…" WITH (FORCE);` desde esa conexión. Elimina después el directorio exacto impreso en `state_dir`, por ejemplo con `Remove-Item -LiteralPath '<ruta de state_dir>' -Recurse` en PowerShell.
