# 0003 · Contexto de arranque por instancia en lugar de globales de Express

**Contexto.** `server.js` pasaba el estado de arranque a `server-core.js` mediante unos 21 globales `express.application.__beatgaler*` y un `let` suelto de `catalog-boot`. Eran estado oculto sin métrica: una guarda no instalada pasaba todas las peticiones sin avisar, y el catálogo sin configurar respondía 503 sin log. Además Express 5.2.1 copia las propiedades de `express.application` al crear la app, así que una instalación posterior a `express()` no llega a esa app (X93).

**Decisión.** Un contexto explícito por instancia (M7.5b).
- `createGuardContext()` (`account-route-guards.js`) devuelve `{ entries, state }`; cada `install*(ctx, opts)` escribe `ctx.entries.<id>` y es idempotente dentro del contexto; los `wrap*` leen la entrada en el momento del registro (lectura perezosa, orden de `ROUTE_GUARD_TABLE` intacto).
- `cloud-boot.js` (`prepareCloudBoot`, `prepareCloudCatalog`, `takeCloudBoot`) traslada el contexto y los servicios del catálogo de `server.js` a `server-core.js`; se consume una sola vez. `server-core.js` sigue siendo un script de nivel superior. El cargador `server-core-auth-bridge-loader` se retiró en M7.5n-n2: el puente de identidad es ahora `cloud-server/server-core-identity-bridge.js` (`createIdentityBridge(core)`; valida sus dependencias y falla con `AUTH_BRIDGE_CORE_INCOMPLETE`), que `server-core.js` exporta y `server.js` lee tras el `require`. Se entrega por el export de `server-core` y no por `takeCloudBoot` (equivalente y más simple).
- Fallo cerrado en producción (decisión del propietario, M7.5b-FC): con `NODE_ENV=production`, un `server-core` cargado sin contexto preparado o sin alguna de las 11 entradas exigidas (`REQUIRED_PRODUCTION_ENTRIES`) lanza `STOP` antes de escuchar. Fuera de producción devuelve un contexto vacío y un único `console.warn`.
- Las estructuras de catálogo `configure*/current*` se sustituyeron por fábricas puras `build*` (B9); los indicadores de idempotencia de runtime pasaron a `WeakSet` de módulo.

**Consecuencias.**
- En producción no cambia el comportamiento, porque todos los lanzadores pasan por `server.js`; quien cargue `server-core` directamente fuera de producción debe llamar antes a `prepareCloudBoot`.
- Las pruebas que cargan `server-core` sin `server.js` se aíslan por contexto y ya no comparten estado de prototipo.
- Quedan fuera de este cambio `res.__beatgalerSessionCorsWrapped`; el contrato `__beatgalerAuthBridge` del cargador quedó retirado en M7.5n-n2 (ver arriba).
- Sin probar con proveedor real: OAuth, cookies con TLS tras el balanceador, drenaje con systemd, SES, Polar y Telegram.

**Estado.** Aceptada. M7.5b completa (B0–B9, FC); M7.5 núcleo en espera.

**Fuentes.** `cloud-server/cloud-boot.js`, `cloud-server/account-route-guards.js`, `cloud-server/server.js`; `DISENO-M7.5b.md`, `REPORTES/M7.5b-B0.md`, `REPORTES/M7.5b-FC.md`; decisiones P-1128 (fallo cerrado), X91, X93.
