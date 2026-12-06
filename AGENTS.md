# BeatGaler — instrucciones para agentes

Para cambios de UI, diseño, Landing, Gallery, MASTER, Design Lab, componentes, interacciones, animaciones o físicas:

1. Leer `BLUEPRINT/DESIGN-SYSTEM/README.md`. Respetar su jerarquía de fuentes y comprobar el código real en el repositorio aparte BeatGaler Studio (`E:\777\app\beatgaler-studio`).
2. Para estructurar o ampliar MASTER y el catálogo de componentes, **leer la transcripción íntegra** de `BLUEPRINT/DESIGN-SYSTEM/UI-COLLECTIVE-TRANSCRIPT-ORIGINAL.txt` como método de referencia; no obligar a usar exactamente las capas del tutorial.
3. **Leer y aplicar antes de diseñar las skills locales pertinentes** de `.agents/skills/<skill>/SKILL.md` (incluidos archivos auxiliares cuando sean necesarios). Para apps: `apple-design`, `emil-design-eng`, `mobile-native`; para movimiento: `animate`, `animation-performance`, `review-animations`; para comparar variantes: `prototype`.
4. La verdad del sistema experimental está en MASTER + Landing + Gallery **ejecutables**, no en especulaciones de Markdown. Proponer → implementar/mostrar → probar → documentar. No suponer que MASTER ya tiene aprobación estética.
5. No confundir el `MASTER` visual de BeatGaler Studio (repositorio aparte) con el MASTER técnico de Cloud.
6. **No desplegar producción sin autorización.** Los cambios a la aplicación requieren validación independiente antes de incorporarse a `main`.

Estas instrucciones no reemplazan las políticas técnicas y de seguridad vigentes en BLUEPRINT.

## Pruebas

Las reglas completas están en `CLAUDE.md` §6 y §8. Lo que más se olvida:

- Ejecutar desde un **worktree limpio** y con entorno vacío (`env -i`); el checkout principal tiene credenciales que algunos módulos leen por ruta fija.
- Por cambio, repetir solo lo afectado: `tsc --noEmit`, `vitest run tests/component-dom tests/integration --environment jsdom`, `node scripts/run-cloud-tests.mjs`, `node scripts/catalog-check.cjs unit|faults`, `npm run test:regressions:v1`. Las pruebas con PostgreSQL corren solo en CI.
- Antes de cerrar: `node scripts/metrics/ratchet.mjs . --against origin/main` (tamaño de los módulos vigilados) y `npx knip` sobre lo tocado (código sin uso).
- Una prueba nueva mide comportamiento, no texto fuente. No se desactiva ni se relaja una prueba para que pase.
- Lo que cambia en pantalla se comprueba además en un navegador real con `node scripts/prueba-manual.cjs` (todo falso, nada sale del PC) y sus sondas en `scripts/prueba-manual/` (`sonda-movil`, `sonda-publisher`, `sonda-invitado`). Guía: `docs/operations/PRUEBA-MANUAL.md`.
- Decir siempre qué quedó sin verificar: dobles de prueba no son proveedor real, y Chrome emulando un teléfono no es un teléfono.

## Publisher (YouTube)

Vive en `src/features/publishing/`. Solo existe en una compilación de desarrollo con `VITE_YOUTUBE_OAUTH_CLIENT_ID` (`publisherSwitch.ts`); producción no lo incluye.

- **Nada sale del navegador hasta que el usuario pulsa publicar.** El único punto de salida es `publishQueue.publish()`.
- **El permiso de Google no llega nunca a los servidores de BeatGaler** ni se guarda: vive en la memoria de la pestaña (`youtubeAccess.ts`). Del canal solo se recuerda, en el navegador, id, nombre y avatar (`rememberedChannel.ts`).
- El servidor solo decide **cuántos** vídeos permite el plan (`publishPermits.ts` ↔ `/catalog/v1/publisher/permits`) y guarda los presets de texto. No recibe vídeo, audio ni datos de Google.
- Capas separadas: plan de publicación (`publishPlan.ts`, sin interfaz), cola (`publishQueue.ts`), motor de vídeo en un Worker (`stillVideoEngine.ts`), subida reanudable (`youtubeUpload.ts`) y presentación (`ui/PublisherV3.tsx`, sin lógica). La lógica nueva va en su capa, no en la presentación.
- Reintentar no repite trabajo: un vídeo ya generado no se regenera, una subida empezada continúa y un beat publicado no se envía dos veces.
- En pantallas de teléfono no se abre: avisa de que está disponible en un ordenador.
- El diseño se aprueba en BeatGaler Studio, que importa estas piezas en vez de copiarlas.
