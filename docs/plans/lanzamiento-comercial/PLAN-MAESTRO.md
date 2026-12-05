# BeatGaler — Plan maestro de lanzamiento comercial

**Fecha:** 2026-12-05 · **Código de referencia:** BeatGaler `main@95c4878`, Studio `main@deef454` · **Estado:** aprobado por el propietario en sesión de preguntas (2026-12-05). Nada implementado todavía.

## 1. Objetivo

Que un productor descubra BeatGaler, entre, pruebe, organice su música, publique vídeos y compre un plan sin ayuda humana.

Reglas de trabajo: reutilizar antes de reconstruir, medir antes de optimizar, una sola versión de cada cosa, y ninguna optimización sin cifra de antes y después.

## 1.1 Regla de código limpio (obligatoria en cada tarea)

Exigencia expresa del propietario (2026-12-05): el código tiene que quedar limpio de verdad. Una tarea no está terminada hasta cumplir los tres pasos.

1. **Antes de escribir código:** nota breve de diseño en `ESTADO.md` de esta carpeta. Dice qué archivos toca, qué reutiliza, qué pieza existente sustituye y qué se va a borrar.
2. **Durante:** una sola implementación de cada cosa. Si la tarea sustituye algo, lo antiguo se borra en la misma tarea, no «más adelante».
3. **Al terminar, revisión de limpieza** sobre todo lo tocado:
   - sin archivos, funciones, exports, estilos, textos, pruebas ni interruptores que ya nadie use;
   - sin dos versiones de la misma pieza;
   - sin comentarios ni documentación que describan algo que ya no existe;
   - comprobado con búsqueda de usos (incluidos imports dinámicos, scripts y workflows) y con `npx knip` sobre las zonas tocadas;
   - el resultado se anota en `ESTADO.md` junto al SHA, los archivos, los comandos y las pruebas.

Si la revisión encuentra código muerto anterior a la tarea en los mismos archivos, también se retira, siempre que tenga prueba que lo cubra o sea evidente que no se usa.

## 2. Cómo leer este plan

- **Aprobado:** decisión del propietario. No se reabre sin motivo nuevo.
- **Técnico:** decisión tomada por el ejecutor; el propietario puede vetarla.
- **Por comprobar:** suposición que hay que verificar antes de construir sobre ella.
- Cada tarea tiene un identificador: `O1-n` (ola 1), `O2-n` (ola 2), `P-n` (Publisher), `C-n` (continuo).

## 3. Inventario comprobado en el código

### 3.1 Publisher de YouTube

- En `main` no hay uploader funcional. Los menús existen pero están apagados (`src/platform/capabilities.ts:44`, `src/features/library/catalog/CatalogBeatCards.tsx:10-12`).
- El uploader web funcional está en la rama archivada `local/youtube-publisher` (punta `3d7cce9`, 16 commits sobre la base `d187d92`). Está en el respaldo `E:\777\app\BeatGaler-plan-backups\ramas-20261203\` y solo se activa en desarrollo.
- Esa rama reutiliza `UploadModal.tsx` (2012 líneas), que `main` eliminó junto con la aplicación de escritorio (`dcd63dd`). Recuperarla no es un simple merge.
- Cómo genera el vídeo hoy: graba la pantalla en tiempo real (canvas + MediaRecorder), en el hilo principal, a 1280×720 en WebM. Un beat de 3 minutos tarda 3 minutos; la pestaña debe estar visible. No admite fondos de vídeo.
- Cómo sube hoy: del navegador directo a Google, en un solo envío, sin reanudar ni reintentar. No comprueba duplicados ni el estado de procesamiento.
- Acceso a Google: token temporal solo en memoria del navegador (cerca de 1 hora), permisos `youtube.upload` y `youtube.readonly`.
- La política de privacidad vigente (`src/features/design/LANDING/LegalPage.tsx:14-18,36`) promete que el token no llega a los servidores de BeatGaler.
- Diseño nuevo: `PublisherV3` en Studio (`DESIGN/MASTER/PublisherV3.tsx`, `PublisherV3Controls.tsx`, `publisher-v3.css`). Es lo que se ve en `/gallery2`. Es solo visual, con datos de demostración. Etapas: Beats → Visual → Metadata → Publish (la programación va dentro de Publish).
- No existe ninguna prueba de comportamiento del renderizado ni de la subida.

### 3.2 Planes y compra

- Planes en `cloud-server/plan-definitions.js:12-67`:

| Identificador interno | Precio | Beats | PROJECT | Vídeos día / mes |
|---|---|---|---|---|
| `free` | $0 | 20 | no | 3 / 31 |
| `paid_entry` | $6.99 al mes | 100 | hasta 1 GB | 10 / 60 |
| `highest_paid` | $11.99 al mes | ilimitado | hasta 1.9 GB | ilimitado |

- El límite de beats sí se aplica en el servidor (`cloud-server/catalog/operations.js:141-147`, error `QUOTA_EXCEEDED`). Los beats en la papelera cuentan.
- Los límites de vídeos por plan están definidos pero nada los aplica.
- Al llegar al límite, la Web solo muestra un texto en español sin botón de compra (`catalogImportSession.ts:42`).
- De la galería al pago hay 4 clics. El pago es por redirección a Polar.
- Al volver del pago, el plan no se actualiza en pantalla hasta pulsar «Refresh status». La vuelta por cancelación (`?billing=return`) se ignora.
- Webhooks, reconciliación y portal de cliente de Polar existen y son duraderos. No hay descuentos.
- Los planes anuales existen apagados.

### 3.3 Entrada, sesión y galería

- No hay router: `src/app/WebExperience.tsx:8-22` decide por la ruta. `/` muestra siempre la landing, aunque haya sesión válida.
- Ya existe un indicador síncrono de «hay sesión recordada» sin usar en la landing (`src/features/auth/webSessionBootstrap.ts:5-12`).
- El botón de la landing «Create Galer» es un enlace a `/signup` con recarga completa de página.
- Registro: correo y contraseña con código de 6 dígitos, o X en ventana emergente. No hay enlaces por correo.
- La galería está construida alrededor del servidor (`createCatalogServices`, `catalogLibraryProvider.tsx:67-130`). Las tarjetas y el reproductor sí aceptan un beat local: el reproductor termina en un `<audio>` normal (`src/hooks/useAudio.ts`).
- Subida: el navegador prepara el archivo, extrae metadatos y portada, y lo envía directo a Telegram; el servidor solo confirma. Hay clave de idempotencia y bloqueo de nombres duplicados.
- Los archivos pendientes viven solo en memoria (`src/platform/webImport.ts:7`): recargar la página los pierde.
- Almacenamiento local existente: utilidad `catalogIdb.ts` y tres bases IndexedDB de caché. El paquete `idb` no está instalado.
- Cada cuenta nueva crea un grupo de Telegram en el registro (`master-storage.js:213`). Capacidad ante muchos registros: sin medir.
- No hay coordinación entre pestañas.
- Estado vacío actual: «Empty Gallery» con un botón. Arrastrar y soltar funciona. Hay textos en español mezclados con inglés.

### 3.4 Medición, legal y soporte

- No hay analytics, ni registro de errores, ni captura de procedencia de visitantes.
- El servidor tiene comprobaciones de salud (`/healthz`, `/readyz`) y eventos estructurados, pero ningún destino de alertas configurado.
- Hay dos copias distintas de los textos legales: `LegalPage.tsx` (actual) y `SettingsPanel.tsx:50-84` (antigua, con marcadores sin rellenar y otro correo).
- La landing aún dice que se puede entrar con Google (`LandingPage.tsx:182`).
- No hay ningún canal de soporte ni de comentarios dentro de la aplicación.

### 3.5 Studio y sistema visual

- Studio y BeatGaler no comparten código. Producción tiene una copia manual de piezas de Studio en `src/features/design/` que ya divergió (barra superior, `beatCard.css`, `gallery.css`, landing, tokens).
- El reproductor de Studio es más nuevo que el de producción; su versión con cristal WebGL está sin aprobar.
- Nadie ha medido el coste real del blur. Único efecto de blur aplicado a cada tarjeta de forma permanente: la insignia «HQ» (`BeatCard.tsx:563`).
- Studio no tiene diseño de Settings ni de planes.
- Ninguno de los dos repositorios usa Storybook, Radix, knip ni size-limit.

### 3.6 Móvil

- El propietario confirma que la aplicación en el teléfono se ve mal y funciona mal. Falta la lista concreta de fallos (tarea O1-9).

## 4. Decisiones aprobadas por el propietario

| # | Decisión |
|---|---|
| D1 | El plan gratuito se queda en 20 beats. El aviso de límite ofrece «Upgrade» y, solo si la papelera tiene beats, «Vaciar papelera». |
| D2 | El trabajo va por olas: ola 1 medir y cobrar; ola 2 entrar sin registro; Publisher en paralelo desde el inicio. |
| D3 | Los trámites de Google (verificación de acceso y auditoría de YouTube) se preparan ya. |
| D4 | El token de Google nunca llega a los servidores. El navegador recuerda el canal para reconectarlo con un clic. Se ajusta una frase de la política. |
| D5 | El diseño definitivo del Publisher es PublisherV3, tal como se ve en `/gallery2`, con sus etapas. |
| D6 | Primera versión del Publisher: imagen estática. Los fondos de vídeo en loop van en una segunda fase. |
| D7 | Invitado: un beat local, reproducible y editable. Sin aviso de «no respaldado». Sin Publisher, PROJECT, papelera ni búsqueda. |
| D8 | Una sola versión de cada pieza visual: la oficial vive en BeatGaler y Studio la toma prestada. |
| D9 | Medición con PostHog, sin cookies y sin cartel de consentimiento. Solo eventos explícitos, sin grabaciones. |
| D10 | Al registrarse o iniciar sesión, el beat del invitado entra siempre, sin preguntar, aunque la cuenta esté llena (un beat por encima del límite). |
| D11 | Plan superior: se anuncia ilimitado, con topes internos de 30 vídeos al día, 300 al mes y 5.000 beats. Los términos incluyen «uso razonable». |
| D12 | Nombres visibles: **Free**, **Producer** ($6.99) y **Studio** ($11.99). Solo mensuales en el lanzamiento. |
| D13 | Una publicación por ola, con autorización del propietario tras su prueba manual. |
| D14 | El móvil es requisito del lanzamiento: landing, registro, galería, planes y pago. El Publisher es solo de ordenador en su primera versión. |
| D15 | No habrá galería de ejemplo. |
| D16 | Este plan vive en BeatGaler aunque el repositorio sea público. |

**Pospuesto con aprobación:** oferta al quinto beat, planes anuales, skills propias, fondos en loop, renderización anticipada (ver P-8).

## 5. Decisiones técnicas del ejecutor

| # | Decisión | Motivo |
|---|---|---|
| T1 | Una sola «caja de beat pendiente» en IndexedDB, con la utilidad `catalogIdb.ts`, para el beat del invitado. **Actualizado 2026-12-05:** se construye en O2-1, no en la ola 1. El pago se abre encima de la página (S3 confirmado), no hay recarga y el archivo que espera durante la compra sigue en memoria. | Se construye una vez; no se añade el paquete `idb`. |
| T2 | Tras el registro, los beats entran por el importador actual en orden 1.º → 2.º. | Conserva el orden visual y no crea un segundo sistema de subida. |
| T3 | El modo invitado es una vista local sencilla con las tarjetas y el reproductor reales. No se simula el catálogo completo. | Simular el servidor en el navegador duplicaría la galería. |
| T4 | Sin máquina de estados nueva: el estado del invitado es «hay o no hay beat en la caja» más el estado de sesión que ya existe. | Menos piezas que mantener. |
| T5 | Regla «límite + 1»: el servidor admite el beat del invitado hasta un beat por encima del límite, nunca más. | Cumple D10 sin abrir una vía de beats gratis ilimitados. |
| T6 | Los identificadores internos `paid_entry` y `highest_paid` no cambian; solo cambia el nombre visible. | Evita migrar datos de facturación. |
| T7 | La redirección con sesión usa el indicador existente y `replaceState`. | Sin parpadeo de la landing y sin bucles con el botón Atrás. |
| T8 | La vuelta del pago se gestiona a nivel de aplicación, no dentro de Settings. | Hoy solo funciona si Settings está abierto. |
| T9 | Sin Storybook, Radix ni monorepo. knip se usa de forma puntual con `npx`, sin instalarlo. | Ninguno resuelve un problema actual. |
| T10 | Studio importa las piezas oficiales por ruta al checkout vecino de BeatGaler (alias de Vite y de TypeScript). | Sin paquetes, versiones ni publicación entre repositorios. |
| T11 | Toda la interfaz en inglés. | Hoy hay mensajes en español mezclados. |
| T12 | Los límites de vídeos se aplican con un contador en el servidor que concede «permisos de publicación». No guarda ningún dato de Google. | Respeta D4. Un cliente manipulado podría saltárselo; riesgo aceptado. |
| T13 | El motor de vídeo nuevo se elige por benchmark, no por preferencia. | Regla del propietario: medir antes de optimizar. |
| T14 | PostHog se integra a mano, no con su asistente `@posthog/wizard`. | El asistente envía el código a un modelo externo, escribe en `.env` y activa por defecto captura automática y cookies, contra D9. |
| T15 | PostHog con `persistence: 'memory'` y todas las capturas automáticas desactivadas de forma explícita. Los botones de la landing navegan sin recargar la página. | Es el único modo sin almacenamiento en el dispositivo en el que está documentado enlazar al visitante anónimo con su cuenta. El enlace dura mientras no se recargue la página. |
| T16 | La compra del servidor se envía a PostHog con un identificador fijo derivado del pedido y su fecha. La bandeja duradera de webhooks sigue siendo la garantía real contra duplicados. | La deduplicación de PostHog es eventual, no estricta. |

## 6. Suposiciones por comprobar

| # | Suposición | Cómo se comprueba | Bloquea |
|---|---|---|---|
| S1 | PostHog mide el embudo sin cookies, enlaza al visitante anónimo con su cuenta en la misma visita y deduplica eventos del servidor. | **Comprobado en documentación (2026-12-05):** sí, con T15 y T16. Recargar la página crea un visitante nuevo. Falta la prueba en un proyecto real. | O1-1 |
| S2 | El plan gratuito de PostHog cubre el volumen inicial e incluye registro de errores. | **Comprobado (2026-12-05):** 1.000.000 de eventos y 100.000 errores al mes, con la misma biblioteca. Los errores con `persistence: 'memory'` se prueban en O1-3. | O1-1 |
| S3 | El pago de Polar puede abrirse encima de la página con la integración actual. | **Comprobado en documentación (2026-12-05):** sí, con sesiones creadas por API añadiendo `embed_origin`, y con el dominio dado de alta en Polar (Settings > Embedding). El acceso se sigue concediendo por webhook. Sin confirmar: autenticación 3DS y móvil; se prueban en sandbox. | O1-6 |
| S4 | Google permite reconectar un canal ya autorizado con un clic, sin repetir permisos. | Prueba con el cliente de Google real. | P-6 |
| S5 | Cupo real de subidas por día del proyecto de Google y si los vídeos de un proyecto sin auditar quedan privados. La documentación oficial es contradictoria. | Consola de Google y una subida de prueba. | P-7 |
| S6 | WebCodecs está disponible en los navegadores objetivo (Chrome, Edge, Safari, Firefox de escritorio). | Benchmark P-2. | P-3 |
| S7 | YouTube procesa bien un vídeo de imagen fija con muy pocos fotogramas por segundo y con el audio original sin recomprimir. | Subidas de prueba en P-2. | P-3 |
| S8 | Telegram aguanta el ritmo de creación de grupos ante muchos registros. | Medición en LAB, con permiso. | Lanzamiento con tráfico |
| S9 | `interruptedUploadJournal.ts` y `artworkThumbnailCache.ts` no tienen usos. | Búsqueda de imports dinámicos, scripts y workflows. | C-4 |

## 7. Ola 1 — Medir y cobrar

Objetivo: saber qué hacen los visitantes y que comprar sea inmediato.

| Tarea | Qué se entrega | Depende de | Criterio de aceptación |
|---|---|---|---|
| O1-1 | PostHog integrado sin cookies: visita, clic en Create Gallery, registro iniciado y completado, beat añadido, límite alcanzado, planes vistos, pago iniciado. Procedencia y UTM en la primera visita. | S1, S2, cuenta de PostHog | Los eventos aparecen una sola vez. Ningún evento lleva nombres de beats, archivos, correos ni tokens. |
| O1-2 | Compra registrada desde el servidor al confirmarla Polar. | O1-1 | Un webhook repetido no duplica la compra. |
| O1-3 | Errores del navegador enviados a PostHog; la pantalla de error deja de decir «BeatVault crashed». | O1-1 | Un error provocado aparece en PostHog con versión y ruta. |
| O1-4 | Con sesión recordada, `/` abre la galería directamente. | — | Sin parpadeo de landing. Sesión caducada → inicio de sesión, sin bucle. Servidor caído → pantalla de reintento. `/privacy` y `/terms` nunca redirigen. Atrás no vuelve a la landing. |
| O1-5 | Al llegar al límite: pantalla de planes en vez de texto, con «Vaciar papelera» si procede. La revisión del beat sigue abierta debajo con su archivo. | — | Tras comprar o vaciar la papelera, el beat termina de importarse sin volver a elegir el archivo. |
| O1-6 | Compra en un paso: pago encima de la página si S3 se confirma; si no, redirección mejorada. El plan se activa solo al volver. La cancelación devuelve a los planes. | S3 | De la galería al pago en 2 clics como máximo. El plan nuevo aparece sin pulsar nada. |
| O1-7 | «Upgrade» en el menú de perfil para Free y Producer. La misma pantalla de planes se abre desde ahí, el límite de beats y el bloqueo de PROJECT. El botón visible en la barra superior (una lente nueva del lienzo WebGL) se diseña en Studio con O2-6. | O1-5 | Una sola pantalla de planes y un solo flujo de compra en todo el código. |
| O1-8 | Nombres Free, Producer y Studio (D12) y topes internos del plan superior (D11). | — | Los nombres antiguos no aparecen en ninguna pantalla. Los topes se aplican en el servidor. |
| O1-9 | Revisión de la aplicación en un teléfono real: lista de fallos con capturas, ordenada por gravedad. | — | Lista entregada al propietario; alimenta O2-5. |
| O1-10 | Un solo texto legal (el de `LegalPage.tsx`), actualizado: PostHog, Polar, uso razonable, canal recordado. Se borra la copia de Settings y la frase de Google de la landing. | — | No queda ninguna copia antigua ni marcador sin rellenar. |
| O1-11 | Enlace «Help & feedback» en el menú de perfil hacia el correo de soporte. | — | Abre un correo a `support@beatgaler.com`. |
| O1-12 | Interfaz solo en inglés (T11). | — | Ningún mensaje en español visible. |
| O1-13 | Aviso cuando el sitio o el servidor caen. | Autorización (toca producción) | Una caída simulada genera un aviso al propietario. |

**Pruebas de la ola:** unitarias para la caja de beat pendiente y la regla de límite; componente para la pantalla de planes; prueba de servidor para D11 y la deduplicación de compras; recorrido en navegador real (Chrome de escritorio y un teléfono) de límite → compra en sandbox de Polar → importación completada.

## 8. Ola 2 — Entrar sin registro

Objetivo: que el visitante pruebe BeatGaler antes de crear cuenta, también desde el teléfono.

| Tarea | Qué se entrega | Depende de | Criterio de aceptación |
|---|---|---|---|
| O2-1 | Galería de invitado: «Create Gallery» abre una galería vacía; el primer beat se guarda en la caja local (T1, se construye aquí) y se puede reproducir y editar. | — | Antes del registro no sale ninguna petición con el beat ni sus metadatos. El beat sigue ahí tras recargar. |
| O2-2 | Al intentar el segundo beat se pide registro o inicio de sesión, sin perder ninguno de los dos archivos. | O2-1 | Cancelar el registro devuelve a la galería de invitado intacta. |
| O2-3 | Migración: tras entrar, los dos beats se importan por el flujo normal (T2) con la regla límite + 1 (T5). El beat local se borra solo tras confirmarse en Telegram y en PostgreSQL. | O2-2 | Ver casos de la sección 8.1. |
| O2-4 | Onboarding: estado vacío con zona grande para soltar, mensajes de la primera subida e indicaciones que aparecen cuando son relevantes. Sin recorridos obligatorios. | O2-1 | Alguien que no conoce BeatGaler añade su primer beat sin ayuda. Navegable con teclado. |
| O2-5 | Reparación del móvil según la lista de O1-9: landing, registro, galería, planes y pago. El Publisher muestra «disponible en ordenador». | O1-9 | El propietario lo aprueba en su teléfono. |
| O2-6 | Rediseño de Settings y planes: se diseña en Studio con las piezas oficiales y se lleva a producción sin duplicar lógica. | C-1, O1-7 | Aprobación visual del propietario. La lógica de compra sigue siendo la de O1. |
| O2-7 | Eventos nuevos del embudo: galería de invitado abierta, primer beat, segundo beat intentado, migración completada o fallida. | O1-1, O2-3 | El embudo completo se ve en PostHog. |

### 8.1 Casos que la migración debe resolver

| Caso | Comportamiento |
|---|---|
| Registro cancelado o fallido | Se vuelve a la galería de invitado con el beat intacto. |
| Recarga o cierre durante el registro o la migración | Al volver, la caja conserva los beats y la importación se reanuda con la misma clave de idempotencia. |
| Inicio de sesión en cuenta existente | El beat entra sin preguntar (D10). |
| Cuenta llena | Entra hasta límite + 1. Por encima, el beat se queda en la caja y se muestran los planes. |
| Subida a Telegram correcta pero fallo al registrar | Se reintenta la misma operación; no se sube otra vez ni se duplica. |
| Segundo beat correcto y primero fallido | Cada beat es independiente; el fallido queda en la caja con opción de reintentar. |
| Doble clic o peticiones repetidas | La clave de idempotencia y el bloqueo por nombre evitan duplicados. |
| Varias pestañas | Solo una pestaña importa a la vez (bloqueo del navegador). |
| Cambio de cuenta a mitad | La caja anota a qué cuenta se asignó el beat antes de enviar; no se importa en otra. |
| Archivo demasiado grande o sin espacio local | Mensaje claro; el beat sigue en memoria durante la sesión y se ofrece registrarse ya. |
| Telegram o PostgreSQL no disponibles | El beat queda en la caja; reintento automático con espera. |

**Regla fija:** ningún beat local se borra hasta verificar su almacenamiento remoto y su registro.

**Pruebas de la ola:** unitarias de la caja y de cada caso de 8.1 con dobles de prueba; prueba de servidor de la regla límite + 1; recorrido en navegador real de invitado → registro → dos beats en la galería, con una recarga a mitad.

## 9. Publisher — en paralelo desde el inicio

| Tarea | Qué se entrega | Depende de | Criterio de aceptación |
|---|---|---|---|
| P-1 | Recuperar la rama archivada sobre el `main` actual, sin la parte de escritorio, tras un interruptor de desarrollo. | — | El flujo actual (lento) funciona en desarrollo con la galería PostgreSQL. |
| P-2 | Benchmark reproducible (sección 9.1). | P-1 | Tabla de tiempos por etapa, guardada en el repositorio. |
| P-3 | Motor nuevo de imagen estática a 1080p, fuera del hilo principal. Candidato: WebCodecs con un contenedor MP4, pocos fotogramas, audio sin recomprimir si YouTube lo acepta. | P-2, S6, S7 | Mucho más rápido que el tiempo real, medido. Funciona con la pestaña en segundo plano. La galería no se ralentiza. |
| P-4 | Interfaz PublisherV3 conectada a la lógica real. Presentación, estado, renderizado y subida en módulos separados. | P-1, C-1 | Las cuatro etapas funcionan con beats reales. Aprobación visual del propietario. |
| P-5 | Subida reanudable por trozos, con reintentos, cancelación y reutilización del vídeo ya generado si la subida falla. | P-3 | Cortar la red a mitad no obliga a regenerar ni a empezar la subida de cero. |
| P-6 | Fiabilidad: canal recordado (D4), prevención de duplicados, programación con zona horaria visible, publicación múltiple con fallos parciales, estado de procesamiento. | P-4, P-5, S4 | Publicar dos veces el mismo beat avisa antes. Una fecha programada coincide con la hora local elegida, incluido el cambio de horario. Si falla 1 de 5, los otros 4 se publican y el fallido se puede reintentar. |
| P-7 | Límites por plan (T12) y reparto del cupo diario de Google. | P-4, S5 | Al alcanzar el límite se muestran los planes. Con el cupo global agotado, el mensaje dice cuándo reintentar. |
| P-8 | Decidir la renderización anticipada con los datos de P-3. | P-3 | Regla: si un beat típico se genera en menos de unos 10 segundos, la renderización anticipada se descarta por innecesaria. Si no, se diseña entonces. |
| P-9 | Fondos de vídeo en loop (segunda fase). | P-3, P-6 | Sin cortes visibles, sin desincronización, con duración igual a la del beat. |
| P-G | Trámites de Google: materiales para la verificación de acceso y la auditoría de YouTube. | Propietario | Formularios enviados por el propietario. |

Nunca se sube un vídeo a YouTube antes de que el usuario pulse publicar.

### 9.1 Benchmark (P-2)

Se mide cada etapa por separado: descarga del beat, lectura y decodificación de la imagen, decodificación del audio, generación de fotogramas, codificación, empaquetado, subida y procesamiento de YouTube.

| Variable | Valores |
|---|---|
| Imagen | 1000×1000, 3000×3000, 6000×6000 |
| Duración del beat | 1, 3 y 6 minutos |
| Cantidad | 1 vídeo y 5 en cola |
| Navegador | Chrome, Edge, Safari, Firefox |
| Equipo | El del propietario y uno modesto |
| Motor | Actual (grabación en tiempo real) y candidato |

Resultado: tabla de tiempos, uso de memoria y si la galería sigue fluida mientras se genera. Con esa tabla se elige el motor (T13).

### 9.2 Clave de renderizado

Cada vídeo generado se identifica por lo que afecta a la imagen y al sonido: archivo de audio, imagen, encuadre, resolución y versión del motor. Cambiar título, descripción, etiquetas o fecha no regenera el vídeo. Los vídeos temporales se borran al publicar, al cerrar el Publisher o al superar un tope de espacio.

## 10. Trabajo continuo

| Tarea | Qué se entrega | Criterio |
|---|---|---|
| C-1 | Mecanismo para que Studio importe las piezas oficiales de BeatGaler (T10). Primeras piezas: tokens, BeatCard, reproductor, barra superior. | Studio compila usando las piezas de BeatGaler. Se borra la copia correspondiente. |
| C-2 | Regla de promoción: cuando una ola toca una pieza duplicada, la unifica. Lo que se aprueba en Studio pasa a BeatGaler y su copia se borra. | No aumenta el número de piezas duplicadas en ninguna ola. |
| C-3 | Medición del blur: fluidez al desplazar una galería grande, con y sin cada efecto. Primer candidato: insignia «HQ». | Cifras de antes y después. Cualquier cambio visible en las tarjetas requiere aprobación del propietario. |
| C-4 | Limpieza: restos de Google, menús de YouTube apagados (cuando P-4 los sustituya), módulos sin uso (S9), mensajes en español, variantes antiguas de Studio. | Cada borrado se verifica contra imports dinámicos, scripts y workflows. |
| C-5 | Reglas para agentes: sección de pruebas y sección del Publisher en `AGENTS.md`. | Sustituye, por ahora, a las skills propias. |

## 11. Dependencias y paralelización

```
O1-1 ──► O1-2, O1-3, O2-7
O1-5 ──► O1-6, O1-7 ──► O2-6
O2-1 (caja local) ──► O2-2 ──► O2-3
O1-9 ──► O2-5
C-1 ──► O2-6, P-4
P-1 ──► P-2 ──► P-3 ──► P-5 ──► P-6 ──► P-9
P-1 ──► P-4 ──► P-6, P-7
P-3 ──► P-8
```

Tres carriles que avanzan a la vez sin tocarse:

1. **Comercial:** O1-1 a O1-8, después O2-6.
2. **Entrada:** O1-4, O1-9 a O1-12, después O2-1 a O2-5.
3. **Publisher:** P-1 a P-7.

La caja de beat pendiente se hace con O2-1. C-1 debe estar antes de O2-6 y P-4. Los trámites de Google (P-G) y la cuenta de PostHog empiezan el primer día porque dependen de terceros.

## 12. Estrategia de pruebas

- Proporcional al riesgo: lo que toca dinero, datos del usuario o migración lleva prueba de comportamiento; lo visual lleva revisión en navegador.
- Las pruebas nuevas miden comportamiento, no texto del código.
- Se ejecutan desde un worktree limpio con los arneses del proyecto (`npm test`, `scripts/catalog-check.cjs`); nunca con credenciales heredadas.
- Cada ola termina con un recorrido en navegador real: Chrome de escritorio y un teléfono.
- Polar se prueba en sandbox. Telegram real y producción, solo con permiso.
- Un PASS con dobles de prueba no es evidencia de proveedor real; se indica en cada cierre.

## 13. Riesgos

| Riesgo | Efecto | Respuesta |
|---|---|---|
| Google tarda en verificar o auditar | El Publisher no puede abrirse al público | Trámites desde el primer día; el resto del lanzamiento no depende de ello. |
| Cupo diario de Google bajo | Pocos vídeos al día entre todos los usuarios | Topes por plan, mensaje claro y solicitud de ampliación en la auditoría. |
| El navegador borra los datos locales del invitado | El invitado pierde su beat | Riesgo aceptado (D7). El registro se ofrece como la forma de guardarlo. |
| Recuperar la rama del Publisher cuesta más de lo previsto | Retraso de P-1 | Se porta por partes: primero acceso y subida, después la interfaz V3 directamente. |
| WebCodecs no disponible en algún navegador | El motor nuevo no funciona ahí | Se conserva el motor actual como alternativa en ese navegador. |
| Medición sin cookies menos precisa | Visitantes que vuelven cuentan dos veces | Aceptado (D9). Se puede cambiar más adelante. |
| Muchos registros a la vez saturan la creación de grupos de Telegram | Registros que quedan a medias | Medir S8 antes de enviar tráfico; el modo invitado ya retrasa el registro al segundo beat. |
| Unificar piezas visuales cambia la apariencia de la galería | Regresión visual en piezas protegidas | Comparación de capturas antes y después; aprobación del propietario. |
| El plan crece durante la ejecución | Retraso del lanzamiento | Lo nuevo va a «pospuesto» salvo que bloquee el objetivo. |

## 14. Recuperación ante fallos

- **Importación:** clave de idempotencia por operación; reanudar repite la misma operación.
- **Beat local:** se conserva hasta la confirmación remota.
- **Compra:** si el pago está confirmado y la pantalla no lo refleja, la aplicación consulta el estado sola; la reconciliación del servidor cubre el webhook perdido.
- **Vídeo generado:** se conserva hasta confirmar la subida; un fallo de subida no regenera.
- **Publicación:** cada ola se despliega desde `main` con un único SHA; volver atrás es desplegar el SHA anterior.

## 15. Herramientas y skills

### 15.1 Herramientas externas

| Herramienta | Decisión |
|---|---|
| PostHog | Se adopta (analytics y errores), sujeto a S1 y S2. |
| Polar | Se mantiene. Descuentos, cuando se retome la oferta. |
| WebdriverIO y Vitest | Se mantienen. |
| knip | Uso puntual con `npx` en C-4. |
| `idb` | No. Ya existe `catalogIdb.ts`. |
| Storybook, Radix, Primer, Spectrum, size-limit, pruebas visuales de WebdriverIO | No por ahora. Se revisan si aparece un problema que resuelvan. |
| Clientes oficiales de Google para JavaScript y Node | No. El de Node exigiría pasar por el servidor y contradice D4; la subida usa el protocolo reanudable directo. |

### 15.2 Skills

Ya instaladas en los dos repositorios (`.agents/skills/`, de Emil Kowalski, licencia MIT):

| Skill | Uso en este plan |
|---|---|
| `mobile-native` | O1-9 y O2-5. Es la de adaptar la Web al teléfono. |
| `break-ui` | Robustez de pantallas nuevas y del móvil. |
| `apple-design`, `emil-design-eng` | Calidad de interfaz en Settings, planes y onboarding. |
| `animation-performance`, `review-animations` | C-3 y movimiento. |
| `prototype` | Variantes en Studio. |

Candidatas externas revisadas:

| Skill | Origen | Decisión |
|---|---|---|
| `web-design-guidelines` | vercel-labs/agent-skills | Instalar. Revisión de accesibilidad, teclado y formularios en O2-4 y O2-6. |
| `composition-patterns` | vercel-labs/agent-skills | Instalar. Diseño de las piezas oficiales en C-1. |
| `react-best-practices` | vercel-labs/agent-skills (MIT) | Instalar como referencia. Buena parte es de Next.js y no aplica. |
| `webapp-testing` | anthropics/skills | No. Usa Playwright y el proyecto usa WebdriverIO. |
| `frontend-design` | anthropics/skills | No. BeatGaler tiene identidad propia y ya cuenta con las de diseño instaladas. |

Antes de instalar cada una: leer su contenido completo, fijar el commit de procedencia y anotar licencia, igual que en `.agents/skills/README.md`.

Skills propias (`beatgaler-*`): pospuestas. Sus reglas van primero a `AGENTS.md` (C-5). Se convierten en skills solo si esas secciones crecen y se usan a menudo.

## 16. Condiciones para publicar cada ola

1. Pruebas automáticas en verde en local (worktree limpio) y en CI.
2. Recorrido en navegador real: escritorio y teléfono.
3. Prueba manual del propietario.
4. Autorización expresa del propietario.
5. Despliegue desde `main` con `bash scripts/aws/deploy.sh`.
6. Comprobación posterior: salud del servidor, registro, subida de un beat y pantalla de planes.

Pendientes ya conocidos que siguen abiertos y no cambian con este plan: G2 y G3, y los flujos con sesión en producción sin probar por falta de una cuenta de prueba controlada. Para abrir a tráfico real hará falta esa cuenta de prueba y Polar en modo producción con los productos renombrados.

## 17. Tareas del propietario

| Cuándo | Tarea |
|---|---|
| Inicio de ola 1 | Crear la cuenta de PostHog en la región UE y pasar la clave del proyecto (empieza por `phc_`; es pública). No ejecutar el asistente `@posthog/wizard` (T14). |
| Ola 1 | Dar de alta `beatgaler.com` en Polar (Settings > Embedding) para el pago sobre la página. |
| Inicio de ola 1 | Revisar y enviar los formularios de Google preparados en P-G. |
| Ola 1 | Renombrar los productos en Polar a Producer y Studio (o autorizarlo). |
| Ola 1 | Autorizar el aviso de caídas (O1-13), que toca producción. |
| Fin de cada ola | Prueba manual y autorización de publicación. |
| Ola 2 | Aprobar en Studio el diseño de Settings, planes y onboarding. |
| Ola 2 | Aprobar el móvil en su teléfono. |
| Antes de enviar tráfico | Decidir la cuenta de prueba en producción. |
