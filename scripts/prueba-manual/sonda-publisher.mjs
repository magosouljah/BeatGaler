// P-1 / P-2: abre el Publisher de desarrollo sobre la prueba manual (todo falso y local), genera el vídeo de un beat en
// un Chrome de verdad y apunta cuánto tarda y qué sale. No toca Google: sin cliente configurado, conectar debe negarse.
//
// Uso (con `node scripts/prueba-manual.cjs --publisher` ya arrancado):
//   node scripts/prueba-manual/sonda-publisher.mjs --clave <contraseña de la cuenta de ejemplo> --salida <carpeta fuera del repo>
//   Opcionales: --app http://127.0.0.1:5170  --correo demo@prueba.local  --beat "Beat de ejemplo 10" (por defecto, la primera tarjeta)
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { remote } from 'webdriverio';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';

const { values } = parseArgs({ options: {
  app: { type: 'string', default: 'http://127.0.0.1:5170' }, correo: { type: 'string', default: 'demo@prueba.local' },
  clave: { type: 'string' }, salida: { type: 'string' }, beat: { type: 'string' },
} });
if (!values.clave || !values.salida) { console.error('Faltan --clave y --salida.'); process.exit(2); }
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(values.app)) { console.error('NEGADO: --app debe ser la prueba local.'); process.exit(2); }
const OUT = path.resolve(values.salida);
fs.mkdirSync(OUT, { recursive: true });
const profile = path.join(OUT, 'perfil');
fs.rmSync(profile, { recursive: true, force: true });

// Imagen de 2×1 píxeles para los beats sin portada.
const image = path.join(OUT, 'imagen.png');
fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEklEQVR4nGP4z8DwH4QZYAwAR8oH+Rq28akAAAAASUVORK5CYII=', 'base64'));

const { chromedriver, chromeBinary } = localChromeOptions();
const browser = await remote({ logLevel: 'error', capabilities: {
  browserName: 'chrome',
  'wdio:chromedriverOptions': { binary: chromedriver },
  'goog:chromeOptions': { binary: chromeBinary, args: ['--headless=new', '--mute-audio', '--window-size=1280,900', `--user-data-dir=${profile}`] },
} });

const ex = (fn, ...args) => browser.execute(fn, ...args);
const exists = (selector) => browser.$(selector).isExisting();
async function waitFor(fn, what, timeout = 30_000) {
  const start = Date.now();
  for (;;) {
    const value = await fn().catch(() => null);
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`no apareció: ${what}`);
    await sleep(150);
  }
}
const shot = async (id) => fs.writeFileSync(path.join(OUT, `${id}.png`), Buffer.from(await browser.takeScreenshot(), 'base64'));
const clickText = (text) => ex((wanted) => {
  const el = [...document.querySelectorAll('button, div, span')].find((node) => (node.tagName === 'BUTTON' || node.children.length === 0) && (node.textContent || '').trim() === wanted);
  if (!el) return false;
  el.click();
  return true;
}, text);
const dialog = () => ex(() => {
  const root = document.querySelector('[role="dialog"]');
  if (!root) return null;
  const button = (text) => [...root.querySelectorAll('button')].find((node) => node.textContent.trim() === text);
  return {
    stage: root.querySelector('[data-publisher-stage]')?.getAttribute('data-publisher-stage'),
    bytes: Number(root.querySelector('[data-publisher-video-bytes]')?.getAttribute('data-publisher-video-bytes') || 0),
    error: root.querySelector('[role="alert"]')?.textContent || null,
    publishDisabled: button('Publish')?.disabled ?? null,
  };
});

const result = { ok: false };
try {
  await browser.url(`${values.app}/gallery`);
  await waitFor(async () => (await exists('#auth-login-identifier')) || (await exists('[data-library-scroll="true"]')), 'inicio de sesión o galería', 90_000);
  if (await exists('#auth-login-identifier')) {
    await browser.$('#auth-login-identifier').setValue(values.correo);
    await browser.$('#auth-login-password').setValue(values.clave);
    await browser.$('.bg-auth-form button[type="submit"]').click();
  }
  await waitFor(() => exists('[data-library-scroll="true"] [data-card]'), 'la galería con beats', 90_000);

  await browser.$(values.beat ? `button[aria-label=${JSON.stringify(`More options for ${values.beat}`)}]` : 'button[aria-label^="More options for"]').click();
  if (!(await waitFor(() => clickText('Upload to YouTube'), 'la entrada «Upload to YouTube» del menú', 10_000))) throw new Error('sin entrada en el menú');
  await waitFor(() => exists('[role="dialog"] [data-publisher-stage]'), 'el panel del Publisher');
  await shot('publisher-1-abierto');

  // Generar con la portada del beat; si no tiene, el panel lo dice y se elige una imagen.
  const generate = async () => {
    const startedAt = Date.now();
    await clickText(result.video ? 'Generate again' : 'Generate video');
    const state = await waitFor(async () => { const now = await dialog(); return now && (now.bytes > 0 || now.error) ? now : null; }, 'el vídeo o un aviso', 180_000);
    return { ...state, wallMs: Date.now() - startedAt };
  };
  let outcome = await generate();
  result.usedBeatCover = !outcome.error;
  if (outcome.error) {
    result.withoutCover = outcome.error;
    await browser.$('#publisher-image').addValue(image);
    outcome = await generate();
  }
  if (!outcome.bytes) throw new Error(`no se generó el vídeo: ${outcome.error}`);

  // El vídeo generado tiene que poder reproducirse y medir 1280×720.
  const video = await waitFor(() => ex(() => {
    const el = document.querySelector('[role="dialog"] video');
    return el && el.readyState >= 1 ? { width: el.videoWidth, height: el.videoHeight } : null;
  }), 'la vista previa del vídeo');
  const summary = await ex(() => document.querySelector('[data-publisher-video-bytes]')?.textContent);
  result.video = { bytes: outcome.bytes, wallMs: outcome.wallMs, summary, ...video };
  await shot('publisher-2-video-listo');

  // Sin canal conectado no se puede publicar, y sin cliente de Google conectar se niega sin abrir nada.
  result.publishDisabledWithoutChannel = outcome.publishDisabled;
  await clickText('Connect YouTube');
  result.connectWithoutGoogleClient = (await waitFor(async () => (await dialog())?.error, 'el aviso de conexión', 20_000));
  result.googleScriptLoaded = await ex(() => Boolean(document.querySelector('script[src*="accounts.google.com"]')));
  await shot('publisher-3-sin-google');
  result.ok = video.width === 1280 && video.height === 720 && result.publishDisabledWithoutChannel === true && !result.googleScriptLoaded;
} catch (error) {
  result.error = String(error.message).slice(0, 300);
  try { await shot('publisher-error'); } catch { /* sin captura */ }
} finally {
  await browser.deleteSession().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
fs.writeFileSync(path.join(OUT, 'resultado.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
