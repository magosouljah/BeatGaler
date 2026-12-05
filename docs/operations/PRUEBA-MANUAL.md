# Prueba manual de BeatGaler en tu PC

Levanta la app completa (Web, Cloud y worker del catálogo) con una base PostgreSQL de usar y tirar. Correo, Google, X, Telegram y cobro son **falsos**: nada sale de tu PC y no se toca producción.

## Arrancar

Abre una ventana **nueva** de PowerShell en la carpeta del repositorio (con `npm install` hecho en la raíz y en `cloud-server`) y escribe:

```powershell
node scripts/prueba-manual.cjs
```

La primera vez tarda uno o dos minutos. Hace falta WSL con PostgreSQL 18: si su laboratorio está apagado, el script lo arranca y lo vuelve a apagar al terminar. Antes de crear nada, comprueba que los puertos 5170–5173 están libres; para usar otros, añade `--puerto 6170`. Se niega a arrancar si encuentra credenciales o direcciones reales en el entorno; en ese caso abre otra ventana. Cuando todo esté listo verás:

- **la app**: `http://127.0.0.1:5170`;
- **la bandeja de correo**: `http://127.0.0.1:5172/correo` (también en `correo.txt`, en el directorio que se indica);
- **acciones de cuenta**: `http://127.0.0.1:5172/cuenta`, para lo que la Web de esta versión aún no tiene (generar nuevos códigos de recuperación, sesiones, exportar y borrar la cuenta). Usa la sesión abierta en la app;
- una **cuenta de ejemplo** con 12 beats: `demo@prueba.local` y la contraseña que se muestra. Esos beats no tienen sonido. Sube un MP3 tuyo para oír algo.

## Qué probar (y qué debería verse)

1. **Alta con correo**: crea una cuenta con un correo inventado. El código de 6 cifras aparece en la bandeja; al escribirlo entras en una Gallery vacía.
2. **Inicio de sesión**: cierra la sesión y vuelve a entrar con el correo y la contraseña.
3. **2.º factor**: en Ajustes activa la verificación en dos pasos con tu app de códigos (clave de configuración). Al activarla, la Web muestra una sola vez los 8 códigos de recuperación (Copiar, Descargar .txt) y pide confirmar que los guardaste. Para generar otros nuevos: en *Acciones de cuenta* confirma tu identidad y pulsa «Nuevos códigos». Al volver a entrar se pedirá el código. Un código de recuperación sirve una sola vez.
4. **Cambiar la contraseña**: pide confirmar tu identidad. Después vale la nueva y la antigua no.
5. **Cambiar el correo**: pide confirmar tu identidad. Llega al correo nuevo un código de 6 cifras (`123-456`, un solo uso, caduca en 15 minutos; tras 5 códigos erróneos queda anulado y hay que pedir otro) y el correo antiguo recibe un aviso. Al confirmarlo se cierran **todas** las sesiones de la cuenta, también la actual (lo exige el contrato, por seguridad): la app lo explica y deja escrito el correo nuevo para volver a entrar.
6. **Restablecer la contraseña**: en «¿Olvidaste la contraseña?», llega a la bandeja un código de 6 cifras (`123-456`). Escríbelo con tu correo y la contraseña nueva. Vale una sola vez y 15 minutos; pedir otro anula el anterior y 5 códigos erróneos lo anulan.
7. **Google y X**: el botón abre una pestaña de un proveedor **falso**. En Google escribe o elige un correo; en X, un usuario. Al continuar, la pestaña dice «Connected to BeatGaler». La app entra sola o vincula el proveedor si ya tenías sesión.
8. **Cerrar todas las sesiones** (en *Acciones de cuenta*): entra con dos navegadores (uno normal y otro privado). «Ver sesiones abiertas» lista las dos. «Cerrar TODAS» hace que ambos vuelvan a pedir el inicio de sesión.
9. **Exportar y borrar la cuenta** (en *Acciones de cuenta*, tras confirmar tu identidad): la exportación descarga `beatgaler-export.json`. Tras el borrado ya no se puede entrar con esa cuenta.
10. **Gallery** (cuenta de ejemplo o la tuya): sube un beat (botón o arrastrar) y comprueba que aparece la tarjeta. Pulsa play y verás avanzar la barra. Pon y quita tags y filtra por ellos. Envía un beat a la papelera, comprueba que sale de la lista, restáuralo o bórralo para siempre.

## Revisión a tamaño de teléfono (sonda)

Con la prueba arrancada, en otra ventana:

```powershell
node scripts/prueba-manual/sonda-movil.mjs --clave <contraseña de la cuenta de ejemplo> --salida <carpeta fuera del repositorio>
```

Recorre las pantallas con Chrome imitando un teléfono táctil y guarda una captura y unas medidas por pantalla (`resultado.json`). Opciones: `--ancho 390 --alto 664` y `--solo landing,galeria`. No sustituye a un teléfono real: no reproduce el teclado, la barra del navegador ni el tacto. La lista de fallos vigente está en [O1-9-MOVIL.md](../plans/lanzamiento-comercial/O1-9-MOVIL.md).

## Publicar en YouTube (solo en desarrollo)

El Publisher no está en producción. Para verlo en la prueba, arranca con `--publisher`:

```powershell
node scripts/prueba-manual.cjs --publisher
```

En el menú de cada tarjeta aparece **Upload to YouTube**. El panel genera el vídeo del beat en unos segundos y lo enseña. No sube nada hasta pulsar **Publish**, y para eso hay que conectar un canal.

Sin más opciones, **Connect YouTube** responde que no está disponible: la prueba no habla con Google. Para conectar un canal de verdad hace falta el identificador de cliente de Google del proyecto (es público, no es un secreto) y que ese cliente admita la dirección de la prueba como origen:

```powershell
node scripts/prueba-manual.cjs --cliente-google <identificador>.apps.googleusercontent.com
```

Con esa opción, **Publish** sube el vídeo al canal real que elijas y muestra el avance. Déjalo en *Private* mientras pruebas. Si la subida se corta o la cancelas, pulsa **Publish** otra vez: continúa donde se quedó.

Comprobación automática de la generación, con la prueba arrancada con `--publisher`:

```powershell
node scripts/prueba-manual/sonda-publisher.mjs --clave <contraseña de la cuenta de ejemplo> --salida <carpeta fuera del repositorio>
```

Abre el panel en un Chrome real, genera el vídeo y apunta tamaño, tiempo y medidas en `resultado.json`. Con `--beat "Beat de ejemplo 10"` usa un beat con portada propia.

## Parar

Pulsa **Ctrl+C**, escribe `stop` y pulsa Intro, o cierra la ventana. El script para los procesos y borra la base y el directorio de la prueba. Termina con «Parado. Base, directorio y procesos de la prueba borrados.». Todo lo que creaste en la prueba desaparece.

## Si se cortó a la fuerza (apagón, ventana matada)

Vuelve a ejecutar `node scripts/prueba-manual.cjs`: primero limpia lo que quedó y después arranca. Para solo limpiar:

```powershell
node scripts/prueba-manual.cjs limpiar
```

Si aun así algo quedara, el registro de la última ejecución está en `%TEMP%\beatgaler-prueba-manual\registro.json`. Contiene la base `bgpm_…` del laboratorio (`127.0.0.1:54329`) y el directorio `run-…`. Para borrarlos a mano: `DROP DATABASE IF EXISTS "bgpm_…" WITH (FORCE);` y `Remove-Item -LiteralPath '<directorio>' -Recurse`. Después borra `registro.json`.

## Límites

Los dobles no prueban la entrega real de correos (SES), los inicios reales de Google o X, Telegram real (subida, reproducción y borrado van contra un Telegram simulado en memoria), los pagos de Polar ni los límites de plan (aquí no hay cuota). El worker del catálogo corre dentro del proceso del Cloud porque el Telegram simulado vive en su memoria.
