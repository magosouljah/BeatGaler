# scripts/metrics — métricas de solo lectura

Miden el repo sin escribir nada en él (solo `git ls-files` y lectura de archivos rastreados). Salida TSV por stdout. Uso: `node scripts/metrics/<script>.mjs <ruta-repo> [modo]`.

- `metrics.mjs` — tabla global (conteos, líneas, E/C/… por área). `node scripts/metrics/metrics.mjs . > metrics.tsv`.
- `classify-tests.mjs` — clasifica pruebas: comportamiento vs. inspección de texto fuente (`summary`|detalle).
- `cloud-reach.mjs` / `src-reach.mjs` — alcance (accesibilidad por imports) de Cloud y Web desde sus entradas; módulos sin alcanzar.
- `trace-files.mjs` — recorre saltos de importación desde archivos dados (`list` para listarlos).
- `refs.mjs` — inventario de herramientas (scripts, deploy, …) y cuántos archivos las referencian.
- `npm-scripts.mjs` — scripts de npm y quién los referencia.
- `pr-checks.mjs` — comprobaciones de un diff `base..head` (por defecto `main..HEAD`).
- `static-guards.mjs` — guardas de texto fuente y a qué workflow pertenecen.
- `lib.mjs` — utilidades comunes.

`refs.mjs` excluye `scripts/metrics/` de sus objetivos y referencias, para que las herramientas no se cuenten a sí mismas.
CI publica las tablas como artefacto informativo `metrics`, incluso si el trinquete falla.

`node scripts/metrics/ratchet.mjs .` comprueba los umbrales y los archivos F/M contra la línea base. Una mejora avisa «actualiza el baseline» y solo falla si se usa `--strict-improve`. Las rutas F/M iniciales quedan registradas en el baseline. Una guarda estática intencional nueva requiere una entrada nominal en `static-guards.allowlist.txt` y sigue contando en F+M.

`--against <ref>` lee el baseline histórico con `git show` y rechaza aumentos de umbrales, umbrales eliminados o altas en el conjunto inicial de archivos F/M. CI usa el SHA base del PR o el SHA anterior al push. En un push inicial de rama o en una ejecución manual usa `HEAD^`. Una referencia anterior a la incorporación del trinquete permite su primera instalación.
`classify-tests.mjs files` añade una 5.ª columna «sujeto» (F/M): `desktop` si todos los archivos que la prueba lee son solo-Desktop (src-reach `desktop-only`, `src-tauri/`, `DESIGN/`, scripts/workflows de release/Desktop); en otro caso, o si no se puede determinar, `v1` (fail-closed). El trinquete conserva `F+M` y añade `F+M:v1` y `F+M:desktop` con umbral propio; la meta 10 mide `F+M:v1`. Un baseline anterior sin esas claves sigue válido en `--against`.
- `identity-cost.cjs` — (M7.4-char) mide lecturas/análisis completos del almacén de identidad por petición autenticada (json y archivo virtual PG), sin base de datos: `node scripts/metrics/identity-cost.cjs [10,1000,10000] [iteraciones]`. Escribe solo en el directorio temporal.
- `G1` (en `metrics.mjs patches`, trinquete) — accesos `.__beatgaler*` (estado oculto en Express/res/runtime) en el Cloud de producción, sin tests. Excluye `__beatgalerAuthBridge` (contrato del cargador) y `postgres-auth-multiprocess-compat.js`. Meta M7.5b: bajar hasta 0. S1/S2 miden definiciones `configureX`/`currentX`, no estos accesos.

## E1 — métricas que miden lo que dicen (2026-11-28)
Los ids existentes conservan su significado; lo redefinido va con id nuevo (umbral propio en el baseline, valor actual al añadirlo).
- `X1` (30) sigue contando claves públicas **y** miembros anidados de `__testing`. `X1p` = exports públicos de `direct-transport-control.js` (por sangría: 2 espacios) y `X1t` = miembros de `__testing` (4 espacios). La meta sobre la interfaz se mide en `X1p`.
- `G1w` — `WeakSet`/`WeakMap`/`Set`/`Map` de módulo (columna 0) creados vacíos en el Cloud de producción: estado de proceso que G1 no ve. `let x = new Map()/Set()` ya está en S3 y no se repite aquí; las constantes con contenido literal no cuentan. Es una heurística de texto: el detalle lista archivos.
- `T12g` — saltos «pasarela» de los 3 escenarios T12: módulos cuyo cuerpo es solo `require`/`import`, reexportación o un objeto de exportación sin lógica. Cota inferior (una función que solo llama a otra no se detecta). `trace-files.mjs` añade la columna `gateway_hops`.
- `O1` reconoce `vitest run <dir>` en los scripts de `package.json` (p. ej. `test:desktop` → `tests/desktop`).
- `src-reach.mjs` sigue el alias de Vite de la build Web (`<dir>/<stem>.ts` → `<stem>.web.ts`, derivado de `vite.config.ts`): el grafo Web (Web-only, shared, `desktop-only`) lo aplica, el grafo Desktop no, y `runtime` es la unión. La fila `Vite web aliases followed` lista los pares. No modela *tree-shaking*.
- `cloud-reach.mjs` separa las **herramientas declaradas** (rutas citadas en `package.json`, `cloud-server/package.json`, `.env.example`, `catalog/api-manifest.json`, `deploy/**`, `scripts/aws/**`, workflows, `docs/operations/**`, `docs/adr/**`; no los planes históricos) de «herramientas sin citar», «solo pruebas» y «nada». La fila `NOT prod-reachable and NOT a declared tool` es la cifra honesta de la meta 5. Modos nuevos: `declared-tools`, `undeclared-tools`.
- `classify-tests.mjs files` añade columnas: 6.ª sujeto por **contenido** (nunca por ruta), 7.ª categoría `a` (guarda de texto con sujeto V1), `b` (Desktop por contenido) o `c` (guarda estática intencional de `static-guards.allowlist.txt`; precede a las demás) y 8.ª la ruta/directorio. El trinquete añade `F+M:a`, `F+M:b`, `F+M:c` (se miden solo si el baseline los declara; sin 7.ª columna cuenta como `a`). `F+M:v1`/`F+M:desktop` siguen siendo por ruta (D22).
