// Benchmark reproducible del motor de vídeo del Publisher (src/features/publishing/stillVideoEngine.ts). Genera
// archivos de prueba con ffmpeg, abre la página de medición en un Chrome real y mide cada caso: tiempo, tamaño,
// fluidez de la página, parecido de la imagen con la portada y si el vídeo es correcto.
// Todo es local: la página se sirve en 127.0.0.1 y no sale a Internet. Nada de Google ni de Telegram.
// Las cifras del motor anterior (grabación en tiempo real) están en docs/plans/lanzamiento-comercial/P-2-BENCHMARK.md.
//
// Uso:  node scripts/publisher-bench/bench.mjs --salida <carpeta fuera del repositorio>
//       Opcionales: --filtro <texto> (solo los casos cuyo nombre lo contiene, p. ej. "6 min wav")   --puerto 5180
//                   --conservar (deja los vídeos generados en <salida>/videos para verlos)
// Necesita ffmpeg y ffprobe en el PATH, Chrome y su ChromeDriver local (ver scripts/catalog-lab/browser-common.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';
import { remote } from 'webdriverio';
import { localChromeOptions, sleep } from '../catalog-lab/browser-common.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { values } = parseArgs({ options: { salida: { type: 'string' }, filtro: { type: 'string' }, conservar: { type: 'boolean', default: false }, puerto: { type: 'string', default: '5180' } } });
const refuse = (message) => { console.error(`NEGADO: ${message}`); process.exit(2); };
if (!values.salida) refuse('falta --salida <carpeta fuera del repositorio>.');
const OUT = path.resolve(values.salida);
if (!path.relative(ROOT, OUT).startsWith('..') && !path.isAbsolute(path.relative(ROOT, OUT))) refuse('--salida debe estar fuera del repositorio.');
const port = Number(values.puerto);
if (!Number.isInteger(port) || port < 1024 || port > 65000) refuse('--puerto debe estar entre 1024 y 65000.');
const FIXTURES = path.join(OUT, 'archivos-de-prueba');
const VIDEOS = path.join(OUT, 'videos');
const EMPTY_ENV = path.join(OUT, 'env-vacio');
for (const dir of [FIXTURES, VIDEOS, EMPTY_ENV]) fs.mkdirSync(dir, { recursive: true });

const tool = (name, args) => {
  const r = spawnSync(name, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) refuse(`no se pudo ejecutar ${name}: instálalo y ponlo en el PATH.`);
  if (r.status !== 0) throw new Error(`${name} falló: ${(r.stderr || '').trim().split(/\r?\n/).pop()}`);
  return r.stdout;
};

// ---- Archivos de prueba: se generan una vez y se reutilizan ----
const MINUTES = [1, 3, 6];
const SIDES = [1000, 3000, 6000];
// Portadas del tamaño exacto del vídeo, para comparar punto por punto: una con degradados y detalle fino, otra con texto y bordes duros.
const EXACT = { fractal: 'mandelbrot=size=1920x1080:rate=1', grafica: 'testsrc2=size=1920x1080:rate=1' };
function fixtures() {
  const make = (name, args) => { const file = path.join(FIXTURES, name); if (!fs.existsSync(file)) tool('ffmpeg', ['-v', 'error', '-y', ...args, file]); };
  for (const minutes of MINUTES) {
    const seconds = minutes * 60;
    make(`beat-${minutes}min.wav`, ['-f', 'lavfi', '-i', `sine=frequency=110:duration=${seconds}:sample_rate=44100`,
      '-f', 'lavfi', '-i', `anoisesrc=color=pink:duration=${seconds}:sample_rate=44100:amplitude=0.3`,
      '-filter_complex', '[0][1]amix=inputs=2,pan=stereo|c0=c0|c1=c0', '-c:a', 'pcm_s16le']);
    make(`beat-${minutes}min.mp3`, ['-i', path.join(FIXTURES, `beat-${minutes}min.wav`), '-c:a', 'libmp3lame', '-b:a', '320k']);
  }
  for (const side of SIDES) make(`portada-${side}.jpg`, ['-f', 'lavfi', '-i', `testsrc2=size=${side}x${side}:rate=1,noise=alls=12:allf=t`, '-frames:v', '1', '-q:v', '3']);
  for (const [name, source] of Object.entries(EXACT)) make(`portada-${name}.png`, ['-f', 'lavfi', '-i', source, '-frames:v', '1']);
}

// ---- Casos ----
function cases() {
  const list = [];
  const add = (group, minutes, format, image, extra = {}) => list.push({ group, engine: 'motor', minutes, format, image, ...extra,
    label: `${minutes} min ${format} · imagen ${image}${extra.note ? ` · ${extra.note}` : ''}` });
  list.push({ group: 'Referencia: la página sin generar nada (5 s)', engine: 'reposo', minutes: 1, format: 'mp3', image: '1000', label: 'reposo' });
  for (const minutes of MINUTES) for (const side of SIDES) add('Duración del beat y tamaño de la imagen (MP3)', minutes, 'mp3', String(side));
  for (const minutes of MINUTES) add('WAV', minutes, 'wav', '3000');
  for (const name of Object.keys(EXACT)) add('Parecido de la imagen con la portada', 1, 'mp3', name, { quality: true });
  for (let n = 1; n <= 5; n++) add('5 seguidos', 3, 'mp3', '3000', { note: `vídeo ${n} de 5`, keepPage: n > 1 });
  add('Condiciones difíciles', 6, 'wav', '3000', { throttle: 4, note: 'página frenada ×4' });
  add('Condiciones difíciles', 6, 'mp3', '3000', { background: true, note: 'pestaña en segundo plano' });
  return list.filter((item) => !values.filtro || item.label.includes(values.filtro));
}
const imageFile = (image) => (/^\d+$/.test(image) ? `portada-${image}.jpg` : `portada-${image}.png`);

// ---- Comprobación del vídeo ----
function inspect(file) {
  const data = JSON.parse(tool('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]));
  const video = data.streams.find((s) => s.codec_type === 'video');
  const audio = data.streams.find((s) => s.codec_type === 'audio');
  // Reproducción completa sin pantalla: cualquier trozo dañado aparece como aviso de ffmpeg.
  const played = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return {
    playsClean: played.status === 0 && !played.stderr.trim(), playWarning: played.stderr.trim().split(/\r?\n/)[0] || null,
    container: ['mp4', 'webm'].find((name) => data.format.format_name.split(',').includes(name)) || data.format.format_name, seconds: Number(data.format.duration) || null,
    video: video ? `${video.codec_name} ${video.width}x${video.height}` : null,
    audio: audio ? `${audio.codec_name} ${Math.round((Number(audio.bit_rate) || 0) / 1000) || '?'} kb/s` : null,
  };
}

// Parecido entre la portada y el fotograma del vídeo en ese segundo, en decibelios (PSNR de la luminancia, que es lo que el
// ojo distingue): por encima de 40 no se aprecia diferencia. Solo vale para portadas del tamaño exacto del vídeo.
function likeness(file, cover, second) {
  const r = spawnSync('ffmpeg', ['-v', 'info', '-ss', String(second), '-i', file, '-i', cover, '-frames:v', '1',
    '-lavfi', '[1:v]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[cover];[0:v][cover]psnr', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const found = /PSNR y:([\d.]+)/.exec(r.stderr || '');
  return found ? Math.round(Number(found[1]) * 10) / 10 : null;
}

// ---- Tabla ----
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
function table(results, environment) {
  const lines = [`Medido el ${environment.date} · ${environment.browser} · ${environment.cpu} · ${environment.memoryGb} GB · ${environment.os}`, ''];
  for (const group of [...new Set(results.map((r) => r.group))]) {
    lines.push(`### ${group}`, '',
      '| Beat | Imagen | Total | Tamaño | Mayor parón de la página | Memoria JS (pico) | Tiempo en segundo plano | Parecido con la portada (inicio / mitad) | Vídeo resultante | Nota |',
      '|---|---|---|---|---|---|---|---|---|---|');
    for (const r of results.filter((item) => item.group === group)) {
      if (r.error) { lines.push(`| ${r.minutes} min ${r.format.toUpperCase()} | ${r.image} | **falló** | | | | | | ${r.error} | ${r.note || ''} |`); continue; }
      if (r.engine === 'reposo') { lines.push(`| — | — | ${secs(r.totalMs)} | | ${r.longestPauseMs} ms | ${r.heapGrowthPeakMb} MB | | | — | |`); continue; }
      const check = `${r.check.container}, ${r.check.video}, ${r.check.audio}, ${r.check.seconds ? `${r.check.seconds.toFixed(1)} s` : 'sin duración escrita'}, ${r.check.playsClean ? 'se reproduce entero' : `se reproduce con avisos (${r.check.playWarning})`}`;
      const likeness = r.likenessStartDb == null ? '' : `${r.likenessStartDb} / ${r.likenessMiddleDb} dB`;
      lines.push(`| ${r.minutes} min ${r.format.toUpperCase()} | ${r.image} | **${secs(r.totalMs)}** | ${(r.bytes / 1_048_576).toFixed(1)} MB | ${r.longestPauseMs} ms | ${r.heapGrowthPeakMb} MB | ${r.hiddenShare} % | ${likeness} | ${check} | ${r.note || ''} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// ---- Ejecución ----
fixtures();
const benchFiles = { name: 'publisher-bench-files', configureServer(server) {
  const named = (req) => path.basename(decodeURIComponent((req.url || '').split('?')[0]));
  server.middlewares.use('/bench-fixtures', (req, res) => {
    const file = path.join(FIXTURES, named(req));
    if (!fs.existsSync(file)) { res.statusCode = 404; res.end(); return; }
    res.setHeader('Content-Length', fs.statSync(file).size);
    fs.createReadStream(file).pipe(res);
  });
  server.middlewares.use('/bench-output', (req, res) => {
    const name = named(req);
    if (req.method !== 'POST' || !/^[\w.-]+$/.test(name)) { res.statusCode = 400; res.end(); return; }
    req.pipe(fs.createWriteStream(path.join(VIDEOS, name))).on('finish', () => res.end('ok'));
  });
} };
const server = await createServer({
  root: ROOT, mode: 'web', envDir: EMPTY_ENV, clearScreen: false, logLevel: 'warn', plugins: [benchFiles],
  server: { host: '127.0.0.1', port, strictPort: true, open: false },
});
await server.listen();

const profile = path.join(OUT, 'perfil');
fs.rmSync(profile, { recursive: true, force: true });
const { chromedriver, chromeBinary } = localChromeOptions();
const browser = await remote({ logLevel: 'error', capabilities: {
  browserName: 'chrome',
  'wdio:chromedriverOptions': { binary: chromedriver },
  'goog:chromeOptions': { binary: chromeBinary, args: ['--headless=new', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--enable-precise-memory-info', '--window-size=1280,900', `--user-data-dir=${profile}`] },
} });

const page = `http://127.0.0.1:${port}/scripts/publisher-bench/bench.html`;
const openPage = async () => {
  await browser.url(page);
  for (let i = 0; i < 400; i++) { if (await browser.execute(() => Boolean(window.bench))) return; await sleep(150); }
  throw new Error('la página de medición no cargó');
};
const results = [];
const environment = {
  date: new Date().toISOString().slice(0, 10), browser: `Chrome ${browser.capabilities.browserVersion} (sin ventana)`,
  cpu: `${os.cpus()[0].model.trim()} (${os.cpus().length} hilos)`, memoryGb: Math.round(os.totalmem() / 2 ** 30), os: `${os.type()} ${os.release()}`,
};
let failed = false;
try {
  const list = cases();
  for (const [index, item] of list.entries()) {
    process.stdout.write(`[${index + 1}/${list.length}] ${item.label} ... `);
    // Página nueva en cada caso, salvo en las series, que miden justo lo que se acumula de un vídeo al siguiente.
    if (!item.keepPage) await openPage();
    if (item.throttle) await browser.sendCommand('Emulation.setCPUThrottlingRate', { rate: item.throttle });
    const save = `${String(index + 1).padStart(2, '0')}.mp4`;
    const spec = { engine: item.engine, audioUrl: `/bench-fixtures/beat-${item.minutes}min.${item.format}`, imageUrl: `/bench-fixtures/${imageFile(item.image)}`, save };
    const tab = await browser.getWindowHandle();
    const saved = path.join(VIDEOS, save);
    fs.rmSync(saved, { force: true });
    await browser.execute((value) => window.bench.start(value), spec);
    const deadline = Date.now() + item.minutes * 60_000 + 180_000;
    // Otra pestaña pasa a primer plano y nadie mira la de la medición hasta que entrega su vídeo.
    if (item.background) {
      await browser.newWindow('about:blank', { type: 'tab' });
      while (Date.now() < deadline && !fs.existsSync(saved)) await sleep(250);
    }
    let outcome = null;
    if (item.background) { await browser.closeWindow(); await browser.switchToWindow(tab); }
    while (Date.now() < deadline) {
      outcome = await browser.execute(() => (window.bench.state === 'done' ? window.bench.result : null));
      if (outcome) break;
      await sleep(500);
    }
    if (item.throttle) await browser.sendCommand('Emulation.setCPUThrottlingRate', { rate: 1 });
    const entry = { ...item, ...(outcome || { error: 'no terminó a tiempo' }) };
    if (!entry.error && entry.bytes) {
      entry.check = inspect(path.join(VIDEOS, save));
      if (item.quality) {
        const cover = path.join(FIXTURES, imageFile(item.image));
        entry.likenessStartDb = likeness(path.join(VIDEOS, save), cover, 0.5);
        entry.likenessMiddleDb = likeness(path.join(VIDEOS, save), cover, item.minutes * 30);
      }
      if (!values.conservar) fs.rmSync(path.join(VIDEOS, save), { force: true });
    } else if (entry.error) failed = true;
    results.push(entry);
    console.log(entry.error ? `FALLÓ: ${entry.error}` : secs(entry.totalMs));
    fs.writeFileSync(path.join(OUT, 'resultados.json'), JSON.stringify({ environment, results }, null, 2));
  }
  fs.writeFileSync(path.join(OUT, 'tabla.md'), table(results, environment));
  console.log(`\nTabla: ${path.join(OUT, 'tabla.md')}`);
} finally {
  await browser.deleteSession().catch(() => {});
  await server.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
process.exit(failed ? 1 : 0);
