# Lanzamiento comercial — estado por tarea

Registro breve exigido por la regla de código limpio (§1.1 del [plan maestro](PLAN-MAESTRO.md)): diseño antes de implementar y revisión de limpieza al cerrar.

## O1-4 — Con sesión recordada, `/` abre la galería

**Rama:** `local/ola1-20261205` · **Base:** `b5f3ff6`

### Diseño (antes de implementar)

- **Toca:** `src/app/WebExperience.tsx` y su prueba `tests/component-dom/webExperience.test.tsx`.
- **Reutiliza:** `hasRememberedWebSessionMarker()` de `src/features/auth/webSessionBootstrap.ts`, que existía sin ningún uso, y `galleryLocation()`.
- **Sustituye:** el efecto que redirigía los marcadores antiguos `/?bgPage=` después del primer render. Pasa a resolverse antes del primer render, junto con la sesión recordada, en una sola función.
- **Borra:** ese efecto. No se añade ningún módulo.
- **Comportamiento:**
  - `/` con sesión recordada → `/gallery` con `replaceState`, sin pintar la landing.
  - Sesión caducada → el control de acceso existente muestra el inicio de sesión. Se prefiere a la landing porque quien tiene el indicador es un usuario que vuelve. El indicador se borra al fallar, así que no hay bucle.
  - Servidor caído → pantalla de reintento existente.
  - `/privacy` y `/terms` no cambian.
  - Atrás, también desde la caché de páginas del navegador (`pageshow`), no devuelve a la landing mientras haya sesión.

### Cierre

- **Archivos:** `src/app/WebExperience.tsx`, `tests/component-dom/webExperience.test.tsx`.
- **Pruebas (worktree limpio, sin servicios reales):**
  - `vitest run` sobre `webExperience`, `publicStartupLoader`, `webEntryWiring.behavior` y `webGalleryDirectAuthBoundary`: 17/17 PASS (3 pruebas nuevas de comportamiento).
  - `tsc --noEmit`: PASS.
  - `node --test tests/web-platform-entry.test.mjs`: 2/2 PASS.
- **Revisión de limpieza:**
  - `hasRememberedWebSessionMarker` deja de ser un export sin uso.
  - El efecto antiguo de `bgPage` quedó eliminado; no hay dos caminos de redirección.
  - `npx knip` no señala nada en `WebExperience`, `webSessionBootstrap`, `galleryLocation` ni `WebGalleryEntry`.
- **Sin verificar:** navegador real (queda para el recorrido de fin de ola) y producción.
- **Observación para C-4:** knip sin configurar lista 182 archivos y 447 exports sin uso en todo el repositorio, pruebas y herramientas incluidas. Hay que revisarlos uno a uno; no es una lista de borrado.

## O1-8 — Nombres Producer y Studio, y tope interno de beats

**Rama:** `local/ola1-20261205` · **Base:** `05979b6`

### Diseño (antes de implementar)

- **Nombres (D12):** el nombre visible sale de `label` en `cloud-server/plan-definitions.js`; la Web lo pinta tal cual. Solo cambia ese campo: `paid_entry` → «Producer», `highest_paid` → «Studio». Los identificadores internos no cambian (T6).
- **Tope de beats (D11):** `quotas.max_beats` del plan superior sigue en `null` («sin límite comercial»), que es lo que la Web anuncia como «Unlimited beats». El tope contra abusos es una constante aparte, `FAIR_USE_MAX_BEATS = 5000`, que `resolveCatalogAccess` (`cloud-server/catalog-assembly.js`) aplica cuando la cuota comercial es `null`. No cambia la forma del objeto de acceso ni el contrato de facturación.
- **Topes de vídeos (30 al día, 300 al mes):** no se añaden ahora. Nada los consumiría hasta P-7 y serían configuración muerta; entran con esa tarea.
- **Toca:** `plan-definitions.js`, `catalog-assembly.js`, sus pruebas (`plan-definitions.test.cjs`, `catalog-assembly.test.cjs`), los datos de ejemplo de tres pruebas Web de facturación y `docs/GLOSSARY.md`.
- **No toca:** títulos de pruebas y guiones de facturación del Cloud que dicen «Paid Entry» o «Highest Paid». Son el nombre interno del nivel en la política de facturación, no texto de pantalla; el glosario fija la equivalencia.
- **Borra:** nada; no sustituye ninguna pieza.

### Cierre

- **Pruebas (worktree limpio, sin servicios reales):**
  - `node scripts/run-cloud-tests.mjs`: 163/163 PASS, con una prueba nueva del tope (cuota `null`, acceso sin cuotas y acceso ausente → 5.000).
  - `vitest run` sobre `billingPortalSettings`, `billingPresentation` y `billingSettings`: 15/15 PASS.
- **Cambio de comportamiento a tener presente:** un acceso sin cuotas, que antes dejaba el catálogo sin techo, ahora también queda en 5.000.
- **Revisión de limpieza:**
  - `FAIR_USE_MAX_BEATS` tiene un único consumidor; no hay constantes ni campos sin uso.
  - Los nombres antiguos ya no aparecen en `src/` ni en las pruebas Web.
  - Comentarios de `plan-definitions.js` y `catalog-assembly.js` actualizados al comportamiento nuevo.
- **Pendiente fuera del código:** renombrar los productos en Polar (tarea del propietario) y los topes de vídeos (P-7).
- **Sin verificar:** navegador real y producción.

## O1-10 (primera parte) — Un solo texto legal

**Rama:** `local/ola1-20261205` · **Base:** `95d509e`

### Diseño (antes de implementar)

- **Toca:** `src/components/SettingsPanel.tsx`, `src/features/design/LANDING/LandingPage.tsx`, `src/features/design/LANDING/LegalPage.tsx` y `tests/component-dom/billingSettings.test.tsx`.
- **Sustituye:** las secciones «Privacy Policy» y «Terms of Service» de Settings por dos enlaces a `/privacy` y `/terms`, que se abren en otra pestaña para no cerrar la galería ni cortar la reproducción.
- **Borra:** la copia antigua de los textos (agosto de 2026, con «[Developer or company name]» y un correo personal), su tipo, su fecha y su función de pintado. Y la frase de la landing que decía que se puede entrar con Google.
- **Añade:** la frase de uso razonable en los términos (D11), con su fecha actualizada.
- **Queda para el final de la ola:** nombrar a PostHog y a Polar y describir el canal recordado. Esos textos deben publicarse junto con las funciones que describen, no antes.

### Cierre

- **Pruebas (worktree limpio):** `tsc --noEmit` PASS; `vitest run` sobre las 11 suites que tocan Settings, la landing o la página legal: 61/61 PASS, con una prueba nueva de los enlaces.
- **Revisión de limpieza:**
  - `SettingsPanel.tsx` baja de 706 a 651 líneas; no queda ninguna referencia a los textos borrados.
  - No hay más menciones a entrar con Google en `src/`.
  - `npx knip` no señala nada en los archivos tocados.
- **Sin verificar:** navegador real y producción.

## O1-1 y O1-3 (primera parte) — PostHog: embudo de entrada y errores

**Rama:** `local/ola1-20261205` · **Base:** `d7cb77a`

### Diseño (antes de implementar)

- **Pieza nueva única:** `src/features/analytics/analytics.ts`. Expone `track`, `identifyAccount`, `forgetAccount` y `reportError`. Carga `posthog-js` de forma diferida y solo en producción (`beatgaler.com`); en desarrollo y en pruebas no carga nada ni envía nada.
- **Configuración (T15):** `persistence: 'memory'` y todas las capturas automáticas desactivadas de forma explícita. Sin carga de scripts externos.
- **Eventos de esta parte:** `landing_viewed` (con UTM y dominio de procedencia), `create_gallery_clicked`, `login_clicked`, `signup_started`, `signup_completed`, `login_completed`, `beat_added`.
- **Identidad:** al confirmarse la cuenta se llama a `identifyAccount(id)`. Solo viaja el identificador de la cuenta; nunca correo, nombre de usuario ni nombres de beats.
- **Errores (O1-3):** la pantalla de error y los errores no capturados llaman a `reportError`. La pantalla deja de decir «BeatVault crashed».
- **Navegación sin recarga:** los botones «Create Galer» y «Log in» de la landing pasan por `src/app/inAppNavigation.ts`. Sin esto, el visitante anónimo y la cuenta nueva no quedan enlazados (T15).
- **Toca:** `LandingPage.tsx` (solo comportamiento, sin cambio visual), `AuthExperienceGate.tsx` (solo llamadas de medición), `catalogImportSession.ts` y `useCatalogGalleryScope.ts` (puerto `onImported`), `main.tsx`, `package.json`.
- **No toca todavía:** `beat_limit_reached`, `plans_viewed` y `checkout_started`. Se añaden con O1-5 a O1-7, que reescriben esos caminos; así no se toca Settings dos veces.
- **Borra:** nada.
- **Región:** la primera clave recibida era de Estados Unidos. El propietario creó un proyecto en la UE el 2026-12-05 y el código usa su clave y `eu.i.posthog.com` (comprobado contra el servicio: la UE acepta la clave y Estados Unidos la rechaza).

### Cierre

- **Archivos nuevos:** `src/features/analytics/analytics.ts`, `src/app/inAppNavigation.ts`, `tests/component-dom/analytics.test.ts`.
- **Archivos tocados:** `LandingPage.tsx`, `AuthExperienceGate.tsx`, `catalogImportSession.ts`, `useCatalogGalleryScope.ts`, `main.tsx`, `package.json` (dependencia `posthog-js` 1.457.11) y la prueba de importación.
- **Pruebas (worktree limpio, sin servicios reales):**
  - `tsc --noEmit`: PASS.
  - `vitest run tests/component-dom tests/integration`: 142 suites, 975 PASS, 1 omitida (ya lo estaba). 9 pruebas nuevas de medición y navegación, y 2 comprobaciones nuevas en la importación.
  - `node scripts/run-unit-tests.mjs`: PASS.
  - Compilación de producción: PASS. La biblioteca queda en un archivo aparte que se pide después de pintar la página (404 kB, 137 kB comprimido); la entrada no crece por ella.
- **Revisión de limpieza:**
  - Retiradas cuatro reexportaciones sin uso de `useCatalogGalleryScope.ts` y tres `export` innecesarios (`IMPORT_NO_FILE_NOTICE`, `BULK_TAGS_MODE_NOTICE`, `SEARCH_DEBOUNCE_MS`) y el de `CatalogTagRename`. Dos pruebas importan ahora `importFailureMessage` de su módulo real.
  - `npx knip` no señala nada en los archivos nuevos ni en los tocados, salvo un aviso sobre el tipo `React` en `useCatalogGalleryScope.ts` anterior a esta tarea y sin relación con ella.
- **Sin verificar:**
  - Que los eventos lleguen a PostHog: la medición solo se enciende en `beatgaler.com`, así que se comprueba tras publicar.
  - Navegador real.
- **Observación:** esta versión de `posthog-js` no ofrece una variante ligera. Si el peso en móvil resulta un problema, la alternativa es enviar los eventos directamente a su API sin la biblioteca.
- **Falta de O1-1 a O1-3:** eventos de límite, planes y pago (con O1-5 a O1-7), y la compra desde el servidor (O1-2).
