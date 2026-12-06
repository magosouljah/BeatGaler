# O1-9 — La aplicación en tamaño de teléfono: lista de fallos

**Fecha:** 2026-12-05 · **Rama:** `local/ola1-20261205` · Alimenta la reparación O2-5.

## Cómo se revisó

- La aplicación completa en local (`scripts/prueba-manual.cjs`: correo, X, Telegram y cobro falsos) y Chrome emulando un teléfono táctil. No se tocó ningún servicio real.
- Tamaños: 390×664 (lo que deja ver el navegador de un teléfono de 390×844), 390×844, 360×640 (Android pequeño) y 844×390 (apaisado).
- Sonda repetible: `node scripts/prueba-manual/sonda-movil.mjs --clave <contraseña de ejemplo> --salida <carpeta>`. Guarda una captura y unas medidas por pantalla.
- Capturas: `E:\777\app\BeatGaler-plan-backups\o1-9-movil-20261205\` (fuera del repositorio), una carpeta por tamaño. Las citadas abajo están en `390x664` salvo que se indique otra.
- Página para el propietario con la lista y las capturas principales: artefacto privado «Fallos en el teléfono».

**Límite:** no es un teléfono real. Cada fallo dice de dónde sale:

- **Captura** — se ve en la emulación.
- **Código** — se comprueba leyendo el código.
- **Teléfono** — solo lo confirma un teléfono real.

## A. Impiden usar la aplicación

| # | Qué pasa | Dónde | Fuente | Captura |
|---|---|---|---|---|
| A1 | El botón «Create account» queda debajo del borde de la pantalla y la página no se desliza. No se puede terminar el registro con correo. | Registro | Captura (390×664 y 360×640) y código | `registro`, `registro-tras-deslizar` |
| A2 | Ajustes sale partido: el menú ocupa más de media pantalla y el contenido queda en una columna estrecha, cortada por la derecha. Los campos de correo y contraseña miden unos 60 px. | Ajustes → Account | Captura | `ajustes-cuenta-1`, `ajustes-cuenta-2` |
| A3 | Planes sale igual de partido: precios, ventajas y botón de compra cortados por la derecha. | Ajustes → Plan (y «Upgrade») | Captura | `planes-1`, `planes-2` |

Causa de A1: la pantalla de entrada crece más que la pantalla y nada permite deslizarla. Lo mismo corta el inicio de sesión en apaisado (C6) y es probable que estorbe con el teclado abierto.

## B. Graves

| # | Qué pasa | Dónde | Fuente | Captura |
|---|---|---|---|---|
| B1 | En teléfonos de 360 px de ancho la galería muestra una sola columna pegada a la izquierda y media pantalla vacía. | Galería | Captura (360×640) | `360x640/galeria-1` |
| B2 | Los botones de perfil, Select, ordenar y buscar flotan encima de la primera fila de tarjetas y tapan las portadas. En modo selección tapan el círculo de la tarjeta derecha. | Galería | Captura | `galeria-1`, `seleccion-una` |
| B3 | La barra de selección múltiple sale cortada («Cancel» no cabe), con una barra de desplazamiento debajo y encima de las tarjetas. | Galería → Select | Captura | `barra-seleccion`, `seleccion-una` |
| B4 | El panel de detalle, el de edición y la revisión al importar no tienen botón de cerrar. Solo se cierran tocando la franja estrecha que queda a la izquierda. | Detalle, edición, importación | Captura y código | `detalle-1`, `editar-1`, `importar-revision-1` |
| B5 | Al tocar una tarjeta se queda con el aspecto de «ratón encima» (portada oscurecida y triángulo grande) hasta tocar otra cosa. Hay 26 estilos de ratón sin proteger y 11 más dentro de componentes. | Galería, landing, menús | Captura y código | `tarjeta-menu` |
| B6 | La galería mide la altura total del teléfono, no la visible. «Add beat» y el reproductor pueden quedar debajo de la barra del navegador. | Galería | Código; teléfono | — |
| B7 | Cambiar el color o el nombre de un tag solo existe con clic derecho. En iPhone no hay forma de hacerlo. | Barra de tags | Código; teléfono | — |

## C. Medios y menores

| # | Qué pasa | Dónde | Fuente | Captura |
|---|---|---|---|---|
| C1 | Controles pequeños para el dedo: «···» de la tarjeta (24×22 px), nombre del beat (16 px de alto), opciones del menú de la tarjeta (unos 33 px), «Skip beat» y «Cancel import». La referencia es 44 px. | Galería, importación | Captura (medidas) | `galeria-1`, `tarjeta-menu` |
| C2 | Campos con letra menor de 16 px: el iPhone amplía la página al escribir y no la devuelve. Son «Add tag» y cuatro campos de Ajustes. | Edición, Ajustes | Captura (medidas); teléfono | `editar-1` |
| C3 | El buscador muestra el texto cortado («Search beat») y se transparentan los botones de debajo. | Galería → buscar | Captura | `barra-buscar` |
| C4 | Mientras suena un beat no se ve el botón «Add beat». El reproductor trae control de volumen, que en iPhone no hace nada. | Reproductor | Captura; teléfono | `tarjeta-reproduciendo` |
| C5 | Galería vacía: dos botones «Add beat» y la barra de botones flotando en medio. | Cuenta nueva | Captura | `390x844/cuenta-galeria-vacia` |
| C6 | En apaisado el inicio de sesión queda cortado y no se desliza (misma causa que A1). | Inicio de sesión | Captura (844×390) | `844x390/entrada-cortada` |
| C7 | Textos de ordenador: «You can also drop one MP3 or WAV directly into your library» y «Add tag, press Enter…». | Importación, edición | Captura | `alta-beat`, `editar-1` |
| C8 | Texto muy pequeño: BPM y tono de la tarjeta (10,5 px) y la nota del registro (10 px). | Galería, registro | Captura (medidas) | `galeria-1`, `registro` |
| C9 | El menú de la tarjeta está hecho con elementos que no son botones y resalta con el ratón. | Galería | Código | `tarjeta-menu` |

## D. Solo lo confirma un teléfono real

- **Sonido en iPhone.** La reproducción por tramos usa una función que el iPhone no ofrece. Existe un camino alternativo en el código, sin probar en un iPhone.
- **Subir un beat desde el teléfono:** selector de archivos del sistema y envío directo.
- **Descargar un beat** en iPhone y Android.
- **Pago encima de la página** (Polar) en pantalla pequeña.
- **Teclado:** si tapa campos y botones en registro, edición y Ajustes.
- **Bordes del iPhone** (muesca y barra inferior): la página no los declara, así que no se ajusta a ellos.
- **Color de la barra del navegador:** no está definido.
- **Arrastrar para recargar y rebote** al deslizar: protegido en parte; falta comprobarlo.
- **Ordenar a mano arrastrando** tarjetas con el dedo.

## Nota sobre la sonda

Con la altura real (390×664) el paso `cuenta-nueva` de la sonda falla: tampoco ella puede pulsar «Create account». Es el fallo A1 y debe pasar cuando O2-5 lo repare.

## Lo que se ve bien

Landing, inicio de sesión (vertical), página de privacidad, menú de perfil, menú de ordenar, ventana «Add beat», revisión de importación, detalle y edición del beat (salvo B4 y C2) y la galería a 390 px de ancho (salvo B2).

## Clasificación para O2-5 (decisión del propietario, 2026-12-05)

Todo salvo Gallery y Publisher conserva el diseño inicial y se va a rediseñar con el Design System. No se pulen pantallas que se van a reemplazar. Los 19 fallos siguen abiertos como **criterios de aceptación**: cada uno se cierra cuando deja de reproducirse, sea por un arreglo de ahora o por el rediseño. Todo diseño de Studio contempla escritorio y móvil.

### 1. Funcionales: se corrigen ya, con el arreglo mínimo

Impiden registrarse, comprar o salir de una pantalla. El arreglo es el más pequeño que lo desbloquea, sin retocar el aspecto.

| # | Arreglo mínimo |
|---|---|
| A1 | La pantalla de entrada se puede deslizar. |
| C6 | Misma causa que A1; se cierra con él. |
| A2 | Ajustes en una sola columna en pantallas estrechas. |
| A3 | Planes en una sola columna: precio y botón de compra visibles. |
| B4 | Botón de cerrar en detalle, edición y revisión de importación. |

### 2. Estructurales: su solución sigue sirviendo tras el rediseño

Son de Gallery, que no se rediseña, o reglas generales de tacto.

| # | Qué se hace | ¿Cambia cómo se ve Gallery en el teléfono? |
|---|---|---|
| B5 | Los estilos de «ratón encima» solo se aplican donde hay ratón. | No |
| B6 | La galería usa la altura visible del teléfono. | No |
| C2 | Los campos usan letra de 16 px en pantallas táctiles (regla general). | No |
| C9 | El menú de la tarjeta se hace con botones de verdad. | No |
| B7 | Color y nombre de un tag con pulsación larga. | No |
| B1 | Columnas de la galería a 360 px. | Sí |
| B2 | La barra de botones deja de tapar la primera fila. | Sí |
| B3 | Barra de selección múltiple que cabe. | Sí |
| C3 | Buscador sin texto cortado ni transparencias. | Sí |
| C4 | «Add beat» visible con el reproductor; sin volumen en iPhone. | Sí |
| C1 (galería) | «···», nombre y opciones del menú con tamaño para el dedo. | Sí |

Los marcados «Sí» cambian el aspecto de Gallery en el teléfono: se diseñan antes en Studio (variante móvil) y los aprueba el propietario.

### 3. Visuales: se resuelven en el rediseño

| # | Dónde se resolverá |
|---|---|
| A2, A3 (acabado) | Rediseño de Ajustes y Planes; ahora solo el arreglo mínimo del grupo 1. |
| C1 (importación) | «Skip beat» y «Cancel import», en el rediseño de la importación. |
| C5 | Galería vacía, con el recorrido de entrada (O2-1). |
| C7 | Textos de ordenador en importación y edición. |
| C8 | Texto muy pequeño: nota del registro, en el rediseño de la entrada; BPM y tono de la tarjeta, con la variante móvil de Gallery. |

### Orden

1. Grupo 1.
2. Grupo 2 sin cambio visible (B5, B6, C2, C9, B7).
3. Variante móvil de Gallery en Studio, aprobación, y el resto del grupo 2.
4. Grupo 3, con cada rediseño.
5. Recorrido del propietario en su teléfono con el apartado D.

## Grupo 1 — hecho (2026-12-05)

Arreglo mínimo, sin pulir pantallas que se rediseñan. Comprobado con la sonda en Chrome emulando 390×664; falta el teléfono real.

| Fallo | Qué se hizo | Comprobación |
|---|---|---|
| A1 | La pantalla de entrada mide lo que la pantalla y se desliza por dentro. | El paso `cuenta-nueva` de la sonda, que fallaba, ya crea la cuenta. |
| C6 | Misma corrección que A1. | No repetida en apaisado: pendiente de la pasada en teléfono. |
| A2, A3 | Por debajo de 640 px Ajustes pasa a una columna: las secciones arriba en una fila y el contenido a todo el ancho. Los enlaces legales del menú se ocultan ahí (siguen en la landing). | Capturas `ajustes-cuenta-*` y `planes-*`: campos, precios y botón de compra enteros. |
| B4 | El botón de cerrar del panel existía pero estaba vacío; ahora muestra «×». La revisión al importar ya tenía «Skip beat» y «Cancel import». | Captura `detalle-1`. |

Los 19 siguen como criterios de aceptación: estos cinco quedan a falta de confirmarlos en un teléfono real (lista D).

## Grupo 2 — hecho hasta ahora (2026-12-05)

| Fallo | Qué se hizo | Comprobación |
|---|---|---|
| B6 | La aplicación mide la altura visible del navegador (`100dvh`); en un ordenador es la misma de antes. | Sonda sin cambios en las capturas; el efecto real solo se ve en un teléfono. |
| C2 | En pantallas táctiles todo campo de texto usa letra de 16 px (`library-ux.css`). | La sonda ya no encuentra ningún campo que provoque zoom (antes 7 pantallas). |

Quedan del grupo 2 sin cambio visible en la galería: B5, C9 y B7. Tocan BeatCard y la barra de tags, que están protegidas: van con pruebas propias, en una tanda aparte.

## Grupo 2 — B5, C9 y B7 (2026-12-05)

| Fallo | Qué se hizo | Comprobación |
|---|---|---|
| B5 | Donde no hay ratón, tocar una tarjeta ya no la deja con aspecto de «ratón encima». Los estilos `:hover` de las hojas de estilo quedan para el rediseño. | Pruebas automáticas; falta verlo en teléfono. |
| C9 | Las entradas del menú de la tarjeta son botones (`role="menuitem"`), con el mismo aspecto. | Pruebas automáticas y sonda del Publisher en Chrome. |
| B7 | Ya existía: la pulsación larga sobre un tag abre el mismo menú que el clic derecho. | Solo confirmable en un iPhone real. |
