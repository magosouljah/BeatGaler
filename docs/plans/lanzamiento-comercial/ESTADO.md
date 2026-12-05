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
