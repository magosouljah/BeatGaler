# Cloud local con PostgreSQL desechable

Usa un checkout limpio con las dependencias de `cloud-server` instaladas. En una consola con entorno limpio, el integrador define `BEATGALER_CLOUD_TEST_ADMIN_URL` con la URL de administración del laboratorio y `BEATGALER_CLOUD_TEST_INSTANCE_ID` con su identificador `bgct-…`. La base de administración debe contener exactamente una fila con ese identificador en `bg_test_lab.lab_identity(instance_id)`.

La URL lleva usuario, base de administración y puerto explícito distinto de 5432. Usa `127.0.0.1` o `[::1]`, sin parámetros ni fragmento. Si el laboratorio exige contraseña, inclúyela en la URL mediante el entorno seguro del laboratorio.

```powershell
node scripts/local-cloud-pg.cjs --port 4140
```

Con `--port 0` (predeterminado), el sistema asigna un puerto HTTP. Espera `cloud_port` y consulta `http://127.0.0.1:<cloud_port>/readyz` para comprobar Cloud y su conexión a PostgreSQL. El lanzador prepara una base nueva y su estado en un subdirectorio temporal propio. `--state-parent DIR` elige un padre existente fuera del checkout. El alta pública y los proveedores reales están desactivados. El arranque usa el plano de control vigente.

Detén el lanzador con Ctrl+C para cerrar Cloud y eliminar la base y el estado. `--keep` conserva ambos tras un arranque correcto. La salida identifica la base mediante `pg_database_path`. Si se mata el lanzador a la fuerza o falla la limpieza, el integrador puede descartar el laboratorio desechable completo.
