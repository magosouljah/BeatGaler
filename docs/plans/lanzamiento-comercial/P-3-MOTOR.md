# P-3 — Motor de vídeo del Publisher: resultados

**Fecha:** 2026-12-05 · **Rama:** `local/ola1-20261205` · **Estado:** medido en Chrome en un equipo. Lo que falta se indica abajo.

## Conclusión

El Publisher genera el vídeo de un beat de 6 minutos en **5 a 6 segundos**. Antes tardaba 6 minutos. El vídeo sale a 1080p en MP4, se genera aunque la pestaña no esté a la vista y la página no se nota mientras tanto.

| Criterio del plan | Resultado |
|---|---|
| Mucho más rápido que el tiempo real, medido | Beat de 1 minuto: 1,1–2,5 s. De 3 minutos: 2,5–4,2 s. De 6 minutos: 4,9–6,3 s. |
| Funciona con la pestaña en segundo plano | Sí: 6 minutos de beat en 6,1 s con la pestaña oculta todo el tiempo. |
| La galería no se ralentiza | El mayor parón de la página mientras genera es de 18–36 ms. En reposo es de 18 ms. |

**Renderización anticipada (P-8):** descartada. La regla del plan la descarta si un beat típico se genera en menos de unos 10 segundos, y el más largo medido tarda 6.

## Qué produce

- MP4 con vídeo H.264 a 1920×1080 y audio AAC (ajuste de 192 kb/s; el archivo sale a unos 179). Es el formato que YouTube recomienda.
- Un fotograma por segundo: la imagen no cambia.
- La portada se ajusta entera sobre fondo negro, sin recortarla.
- Tamaño: unos 1,8 MB por minuto de beat (6 minutos ≈ 10,4 MB). Casi todo es audio.
- Duración exacta a la del beat. Todos los vídeos se comprobaron con `ffprobe` y se reprodujeron enteros con `ffmpeg`.

## Calidad de la imagen

Se comparó un fotograma del vídeo con la portada original, con dos imágenes exigentes de 1920×1080 (un fractal y una carta de ajuste con texto fino). El parecido se mide en decibelios: por encima de 40, la diferencia no se aprecia a simple vista.

| Imagen | Al inicio | A mitad del vídeo |
|---|---|---|
| Fractal | 46,3 dB | 50,8 dB |
| Carta de ajuste | 48,1 dB | 54,0 dB |

La medida es sobre el brillo de la imagen. El color se guarda con la mitad de resolución, como en todo vídeo de YouTube.

## Lo que no se pudo comprobar aquí

| Pendiente | Por qué | Quién lo desbloquea |
|---|---|---|
| Que YouTube acepte y procese bien estos vídeos (suposición S7) | Hace falta el Google real. | Propietario: identificador de cliente de Google y permiso para subir vídeos de prueba. |
| Edge, Firefox y Safari (suposición S6) | En este equipo solo hay Chrome. Si un navegador no puede codificar H.264 o AAC, el Publisher lo dice y no genera. | Instalar Edge y Firefox; para Safari, un Mac o un iPhone. |
| Un equipo más modesto | Frenar la página no frena al codificador. El equipo usado ya es de gama de entrada. | Repetir en otro equipo. |
| Beats muy largos (más de 6 minutos) y archivos dañados | No se midieron. Con una imagen dañada el motor responde con un aviso claro, comprobado. | P-4, con beats reales. |

## Decisiones

- **Un solo motor.** El de grabación en tiempo real se borró. No hay motor de reserva.
- **Audio siempre en AAC.** Copiar el MP3 tal cual ahorraría 1–2 segundos, pero nadie ha comprobado que YouTube lo procese bien. Se añadirá cuando S7 esté comprobada.
- **Codificador por software.** En este equipo, el de la tarjeta gráfica tarda el doble y deja archivos mayores (medido en P-2).
- **Calidad fija:** 8 megabits por segundo para la imagen. Con una imagen fija el archivo gasta mucho menos; ese ajuste solo marca el techo.
- **El trabajo va fuera de la página** (`stillVideoWorker.ts`). Cancelar lo detiene en el acto.

## Tabla completa

Chrome 152 sin ventana · AMD Athlon 3000G (4 hilos) · 13 GB · Windows 10. Una pasada por caso. Para repetirla (unos 10 minutos; hacen falta `ffmpeg`, Chrome y su ChromeDriver):

```powershell
node scripts/publisher-bench/bench.mjs --salida <carpeta fuera del repositorio>
```

Con `--filtro "6 min wav"` se ejecutan solo los casos cuyo nombre contiene ese texto. Con `--conservar` se guardan los vídeos.

| Beat | Imagen | Total | Tamaño | Mayor parón de la página |
|---|---|---|---|---|
| (página en reposo, 5 s) | — | — | — | 18 ms |
| 1 min MP3 | 1000 | **2,0 s** | 2,3 MB | 36 ms |
| 1 min MP3 | 3000 | **1,6 s** | 1,8 MB | 18 ms |
| 1 min MP3 | 6000 | **2,5 s** | 1,8 MB | 18 ms |
| 3 min MP3 | 1000 | **4,2 s** | 6,6 MB | 18 ms |
| 3 min MP3 | 3000 | **3,4 s** | 5,2 MB | 29 ms |
| 3 min MP3 | 6000 | **4,1 s** | 5,2 MB | 32 ms |
| 6 min MP3 | 1000 | **6,1 s** | 13,2 MB | 28 ms |
| 6 min MP3 | 3000 | **5,8 s** | 10,4 MB | 34 ms |
| 6 min MP3 | 6000 | **6,3 s** | 10,4 MB | 29 ms |
| 1 min WAV | 3000 | **1,1 s** | 1,8 MB | 18 ms |
| 3 min WAV | 3000 | **2,5 s** | 5,2 MB | 31 ms |
| 6 min WAV | 3000 | **4,9 s** | 10,3 MB | 20 ms |
| 6 min WAV, página frenada ×4 | 3000 | **5,1 s** | 10,3 MB | 34 ms |
| 6 min MP3, pestaña en segundo plano | 3000 | **6,1 s** | 10,4 MB | no se mide: la pestaña no se dibuja |

Cinco vídeos seguidos de 3 minutos: 3,5 · 3,3 · 3,3 · 3,3 · 3,1 s. La memoria de JavaScript no crece de uno al siguiente (pico de 0 a 10 MB en toda la pasada).

Todos los vídeos: MP4, H.264 a 1920×1080, AAC a unos 179 kb/s, duración exacta, se reproducen enteros.
