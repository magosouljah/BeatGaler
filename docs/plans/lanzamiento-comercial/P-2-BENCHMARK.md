# P-2 — Benchmark del Publisher

**Fecha:** 2026-12-05 · **Rama:** `local/ola1-20261205` · **Estado:** medido en Chrome en un equipo; el resto queda pendiente y se indica abajo.

> **Nota (P-3, 2026-12-05):** este documento queda como registro histórico. El candidato ya es el motor del producto (`src/features/publishing/stillVideoEngine.ts`) y sus cifras vigentes están en [P-3-MOTOR.md](P-3-MOTOR.md). `realtimeVideoEngine.ts` y `candidateEngine.ts` se borraron, y la herramienta de medición mide ahora solo el motor del producto: las tablas de abajo ya no se pueden repetir tal cual.

## Conclusión

El motor candidato genera el vídeo de un beat de 6 minutos en **3 a 7 segundos**. El motor actual tarda **6 minutos**, porque graba mientras el beat suena. La diferencia es de 50 a 120 veces, y el candidato además sale a 1080p en MP4 (el actual, a 720p en WebM).

Con estos datos se elige el candidato como motor del Publisher (decisión T13). P-3 lo convierte en el motor del producto.

| Beat | Motor actual | Candidato (ajuste por defecto) | Candidato (codificador por software) |
|---|---|---|---|
| 1 minuto | 60 s | 1,5–2,1 s | sin medir |
| 3 minutos | 181 s | 3,4–4,1 s | sin medir |
| 6 minutos | 362 s | 6,2–7,5 s | 2,9 s (MP3) · 4,5 s (WAV) |

## Qué se aprende para P-3

1. **Lo que tarda es el vídeo, no el audio ni la imagen.** Con una imagen fija y un fotograma por segundo, casi todo el tiempo se va en codificar esos fotogramas.
2. **El codificador de la tarjeta gráfica es el lento.** Es el que Chrome elige por defecto en este equipo. Va a unos 60 fotogramas por segundo y llena el vídeo de datos que no hacen falta (37,7 MB). El codificador por software tarda la mitad y deja el archivo en 16,5 MB, de los que 14,4 MB son el audio. P-3 debe pedir el de software.
3. **Pocos fotogramas.** A 25 por segundo el mismo beat tarda 143 segundos. Un fotograma por segundo basta para una imagen fija; si YouTube acepta menos, se puede bajar más.
4. **El tamaño de la imagen casi no importa.** Una portada de 6000 píxeles añade 0,3 segundos frente a una de 1000.
5. **Copiar el MP3 tal cual es gratis** (0,1 s). Recodificarlo a AAC cuesta unos 0,6 segundos por minuto de beat. Un WAV hay que codificarlo siempre.
6. **Cinco vídeos seguidos tardan lo mismo cada uno** (3,4 s) y la memoria no crece de uno a otro.
7. **La página se nota un poco mientras genera.** En reposo, el mayor parón entre dos fotogramas de pantalla es de 18 ms. Generando sube a 70–160 ms, a 215–270 ms con la imagen de 6000 y a 483 ms con la página frenada cuatro veces. Son tirones sueltos, no un bloqueo, pero confirman lo previsto: P-3 saca el motor del hilo principal.
8. **Memoria.** La memoria de JavaScript apenas se mueve. Lo que ocupa sitio es el vídeo terminado, que se guarda entero en memoria (lo que pese), y, cuando se recodifica el audio, el audio decodificado (calculado, no medido: unos 21 MB por minuto de beat).

**Renderización anticipada (P-8):** la regla del plan dice que se descarta si un beat típico se genera en menos de unos 10 segundos. Con estos datos se descartaría. Se decide en P-3 con el motor definitivo.

## Lo que no se pudo medir aquí

| Pendiente | Por qué | Quién lo desbloquea |
|---|---|---|
| Subida a YouTube y su procesamiento | Hace falta el Google real. | Propietario: identificador de cliente de Google y permiso para subir vídeos de prueba. |
| Que YouTube acepte un vídeo de 1 fotograma por segundo y con el MP3 sin recodificar (suposición S7) | Igual que la anterior. Los archivos son correctos según `ffprobe` y se reproducen enteros con `ffmpeg`, pero eso no garantiza que YouTube los procese bien. | Propietario. |
| Edge, Firefox y Safari | En este equipo solo está instalado Chrome. Safari no existe en Windows. | Instalar Edge y Firefox; para Safari, un Mac o un iPhone. |
| Un equipo modesto de verdad | Solo se pudo frenar la página, que no frena al codificador. El equipo usado ya es modesto (ver «Equipo»). | Repetir en otro equipo. |
| Descarga del beat desde Telegram | La medición sirve los archivos en local. La descarga real usa el camino normal de descargas, que no cambia. | Prueba con Telegram real, con permiso. |
| Etapas del motor actual por separado | Graba todo a la vez; solo se puede medir el total. | No hace falta: se retira. |
| La pestaña en segundo plano | Es un criterio de P-3 y se prueba allí. | P-3. |

## Riesgos anotados para P-3

- **MP3 dentro de MP4.** Es válido y se reproduce, pero no es lo habitual. Si YouTube no lo procesa bien, se recodifica a AAC: el beat de 6 minutos pasa de 2,9 a unos 4,5–5 segundos.
- **AAC no existe en todos los navegadores.** Antes de usarlo hay que preguntar al navegador si puede codificarlo y tener una alternativa.
- **Calidad del vídeo.** El ajuste usado (1 megabit por segundo, un fotograma clave cada 10) es de prueba. P-3 debe elegir el que deje la portada nítida con el archivo más pequeño.
- **Aviso en los vídeos del motor actual.** `ffmpeg` reproduce los vídeos del motor actual con un aviso en el audio («Error parsing Opus packet header») y sin duración escrita en el archivo. No afecta al candidato. Se anota porque el motor actual se usa en desarrollo hasta P-3.

## Equipo y método

- **Equipo:** AMD Athlon 3000G con gráficos Radeon Vega (4 hilos), 13 GB de memoria, Windows 10. Es un procesador de gama de entrada.
- **Navegador:** Chrome 152, sin ventana.
- **Archivos de prueba:** generados con `ffmpeg`. Audio de 1, 3 y 6 minutos (tono más ruido rosa, estéreo, 44,1 kHz) en WAV de 16 bits y en MP3 a 320 kb/s. Imágenes JPEG cuadradas de 1000, 3000 y 6000 píxeles, con detalle y ruido.
- **Motor actual:** `src/features/publishing/realtimeVideoEngine.ts`, sin modificar. Graba un lienzo de 1280×720 y el audio en tiempo real.
- **Motor candidato:** `scripts/publisher-bench/candidateEngine.ts`. Dibuja la imagen en 1920×1080, la codifica en H.264 con WebCodecs a 1 fotograma por segundo y empaqueta en MP4 con la biblioteca `mediabunny`.
- **Comprobación de cada vídeo:** `ffprobe` (formato, medidas, pistas y duración) y una reproducción completa con `ffmpeg`.
- **Fluidez:** mayor parón entre dos fotogramas de pantalla de la propia página mientras genera.
- **Una pasada por caso.** Los tiempos del candidato variaron menos de 0,5 s entre las dos pasadas que se hicieron.

Para repetirlo (unos 25 minutos; hacen falta `ffmpeg`, Chrome y su ChromeDriver):

```powershell
node scripts/publisher-bench/bench.mjs --salida <carpeta fuera del repositorio>
```

Con `--filtro "6 min wav"` se ejecutan solo los casos cuyo nombre contiene ese texto. Deja `resultados.json` y `tabla.md` en la carpeta de salida.

## Tablas

Tiempos en segundos. «Vídeo» y «Audio» se ejecutan a la vez, por eso no suman el total. «Mayor parón» es el de la página mientras genera.

### Referencia: la página sin generar nada

Mayor parón en 5 segundos: **18 ms**.

### Candidato: MP3 copiado tal cual

Todos los vídeos: MP4, H.264 a 1920×1080, MP3 a 320 kb/s, duración exacta, se reproducen enteros.

| Beat | Imagen | Total | Imagen | Leer audio | Vídeo | Audio | Empaquetar | Tamaño | Mayor parón | Memoria JS (pico) |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 min | 1000 | **2,0** | 0,0 | 0,0 | 1,8 | 0,1 | 0,2 | 7,1 MB | 72 ms | 16 MB |
| 1 min | 3000 | **1,5** | 0,1 | 0,0 | 1,2 | 0,1 | 0,2 | 6,2 MB | 108 ms | 7 MB |
| 1 min | 6000 | **2,1** | 0,4 | 0,0 | 1,5 | 0,1 | 0,1 | 6,2 MB | 269 ms | 0 MB |
| 3 min | 1000 | **3,4** | 0,0 | 0,0 | 3,1 | 0,1 | 0,2 | 21,2 MB | 108 ms | 33 MB |
| 3 min | 3000 | **3,4** | 0,1 | 0,0 | 3,1 | 0,1 | 0,2 | 18,8 MB | 162 ms | 11 MB |
| 3 min | 6000 | **3,7** | 0,3 | 0,0 | 3,2 | 0,1 | 0,2 | 18,3 MB | 215 ms | 3 MB |
| 6 min | 1000 | **6,2** | 0,0 | 0,0 | 5,9 | 0,1 | 0,2 | 42,4 MB | 72 ms | 56 MB |
| 6 min | 3000 | **6,3** | 0,1 | 0,0 | 6,0 | 0,1 | 0,2 | 37,7 MB | 108 ms | 45 MB |
| 6 min | 6000 | **6,6** | 0,3 | 0,0 | 6,0 | 0,1 | 0,2 | 36,3 MB | 215 ms | 10 MB |

### Candidato: audio recodificado a AAC (imagen de 3000)

Todos los vídeos: MP4, H.264 a 1920×1080, AAC a unos 180 kb/s, duración exacta, se reproducen enteros.

| Beat | Origen | Total | Imagen | Decodificar audio | Vídeo | Audio | Empaquetar | Tamaño | Mayor parón | Memoria JS (pico) |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 min | MP3 | **1,6** | 0,1 | 0,1 | 1,2 | 0,4 | 0,2 | 5,1 MB | 90 ms | 40 MB |
| 3 min | MP3 | **4,1** | 0,1 | 0,4 | 3,4 | 1,8 | 0,2 | 15,7 MB | 126 ms | 23 MB |
| 6 min | MP3 | **7,5** | 0,1 | 0,8 | 6,4 | 3,7 | 0,2 | 31,6 MB | 143 ms | 43 MB |
| 1 min | WAV | **1,5** | 0,1 | 0,1 | 1,3 | 0,4 | 0,1 | 5,1 MB | 72 ms | 32 MB |
| 3 min | WAV | **3,7** | 0,1 | 0,2 | 3,2 | 1,7 | 0,2 | 15,7 MB | 124 ms | 10 MB |
| 6 min | WAV | **6,7** | 0,1 | 0,3 | 6,1 | 3,5 | 0,2 | 31,6 MB | 125 ms | 0 MB |

### Candidato: variantes (beat de 6 minutos, imagen de 3000)

Todos los vídeos se reproducen enteros y con la duración exacta.

| Variante | Audio | Total | Vídeo | Audio | Tamaño | Mayor parón |
|---|---|---|---|---|---|---|
| Ajuste por defecto (referencia) | MP3 copiado | **6,3** | 6,0 | 0,1 | 37,7 MB | 108 ms |
| Codificador por software | MP3 copiado | **2,9** | 2,7 | 0,1 | 16,5 MB | 126 ms |
| Codificador de la tarjeta gráfica | MP3 copiado | **6,2** | 5,9 | 0,1 | 37,7 MB | 89 ms |
| 25 fotogramas por segundo | MP3 copiado | **143,5** | 143,2 | 0,1 | 56,9 MB | 108 ms |
| Codificador por software | WAV a AAC | **4,5** | 4,0 | 3,5 | 10,5 MB | 126 ms |
| Página frenada ×4 (no frena al codificador) | WAV a AAC | **7,5** | 6,5 | 3,7 | 31,6 MB | 483 ms |

### Candidato: 5 vídeos seguidos (3 minutos, MP3 copiado, imagen de 3000)

Totales: 3,4 · 3,4 · 3,4 · 3,4 · 3,4 s. Mayor parón entre 108 y 162 ms. La memoria de JavaScript no crece de un vídeo al siguiente.

### Motor actual: grabación en tiempo real

Todos los vídeos: WebM, VP9 a 1280×720, Opus, sin duración escrita en el archivo. El motor no separa etapas: solo hay total.

| Beat | Imagen | Total | Tamaño | Mayor parón |
|---|---|---|---|---|
| 1 min MP3 | 1000 | **60,5** | 3,2 MB | 54 ms |
| 1 min MP3 | 3000 | **60,4** | 4,8 MB | 54 ms |
| 1 min MP3 | 6000 | **60,6** | 4,8 MB | 215 ms |
| 3 min MP3 | 3000 | **181,1** | 14,4 MB | 54 ms |
| 6 min MP3 | 3000 | **362,1** | 28,8 MB | 54 ms |

Cinco vídeos seguidos de 1 minuto: 60,4 · 60,6 · 60,4 · 60,4 · 60,4 s.
