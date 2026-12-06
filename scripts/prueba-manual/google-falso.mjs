// Un Google de mentira para la sonda del Publisher. Atiende en local lo que el Publisher pide a Google: el permiso, el
// canal y la subida de vídeo por trozos. El navegador de la sonda se arranca con `chromeArgs`, que desvían a este
// servidor las dos direcciones de Google que usa el Publisher; así la aplicación no cambia y nada sale del equipo.
// Los vídeos recibidos se guardan en `dir` para poder inspeccionarlos.
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CHANNEL = { id: 'UCprueba', snippet: { title: 'Canal de prueba', thumbnails: {} } };
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'authorization,content-type,content-range,x-upload-content-type,x-upload-content-length',
  'Access-Control-Expose-Headers': 'Location,Range',
  'Cache-Control': 'no-store',
};
// Lo mínimo de Google Identity Services: concede el permiso pedido sin abrir ninguna ventana.
const IDENTITY_SCRIPT = `window.google={accounts:{oauth2:{
  initTokenClient(config){return{requestAccessToken(){setTimeout(()=>config.callback({access_token:"permiso-de-prueba",expires_in:3600,scope:config.scope}),50);}};},
  revoke(token,done){done({successful:true});}
}}};`;
/** Google conserva lo recibido en múltiplos de 256 KiB. */
const KEPT_UNIT = 256 * 1024;

function openssl() {
  const candidates = ['openssl', ...['ProgramFiles', 'ProgramW6432'].map((name) => process.env[name]).filter(Boolean)
    .flatMap((root) => [path.join(root, 'Git', 'mingw64', 'bin', 'openssl.exe'), path.join(root, 'Git', 'usr', 'bin', 'openssl.exe')])];
  for (const candidate of candidates) {
    try { execFileSync(candidate, ['version'], { stdio: 'ignore' }); return candidate; } catch { /* siguiente */ }
  }
  throw new Error('Hace falta openssl (viene con Git para Windows) para el certificado de prueba.');
}

/**
 * Arranca el Google de mentira. `cutAfterBytes`: la primera subida se corta a mitad de un trozo, cuando han llegado esos
 * bytes; sirve para comprobar que el Publisher continúa la subida. Se corta dos veces seguidas porque el navegador
 * repite por su cuenta, una vez, un envío cortado: solo el segundo corte llega al Publisher.
 */
export async function startFakeGoogle({ dir, port = 5175, cutAfterBytes = 0 }) {
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, 'google-falso.key'), cert = path.join(dir, 'google-falso.crt');
  execFileSync(openssl(), ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=google-falso', '-keyout', key, '-out', cert], { stdio: 'ignore' });

  /** Cada subida: lo que pidió el Publisher y lo que llegó. */
  const uploads = [];
  const seen = { identity: 0, channel: 0, asks: 0, cuts: 0 };
  let cutsLeft = cutAfterBytes > 0 ? 2 : 0;

  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const url = new URL(req.url, `https://${req.headers.host}`);
    const reply = (status, headers = {}, body = '') => { res.writeHead(status, { ...CORS, ...headers }); res.end(body); };
    const json = (status, value, headers = {}) => reply(status, { 'Content-Type': 'application/json', ...headers }, JSON.stringify(value));
    if (req.method === 'OPTIONS') { reply(204); return; }
    if (url.pathname === '/gsi/client') { seen.identity++; reply(200, { 'Content-Type': 'text/javascript' }, IDENTITY_SCRIPT); return; }
    if (url.pathname === '/youtube/v3/channels') { seen.channel++; json(200, { items: [CHANNEL], pageInfo: { totalResults: 1 } }); return; }
    // Devuelve un vídeo ya recibido, para que la sonda lo abra en el navegador y lo mida.
    const received = /^\/subido\/(\d+)$/.exec(url.pathname);
    if (received) { const file = uploads[Number(received[1]) - 1]?.file; if (file) reply(200, { 'Content-Type': 'video/mp4' }, fs.readFileSync(file)); else reply(404); return; }
    if (url.pathname !== '/upload/youtube/v3/videos') { reply(404); return; }

    if (req.method === 'POST') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const id = uploads.length + 1;
        uploads.push({ id, details: JSON.parse(Buffer.concat(chunks).toString('utf8')), total: Number(req.headers['x-upload-content-length']), type: req.headers['x-upload-content-type'], held: Buffer.alloc(0), pieces: [], file: null });
        reply(200, { Location: `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=${id}` });
      });
      return;
    }
    const upload = uploads[Number(url.searchParams.get('upload_id')) - 1];
    const range = /^bytes (\*|(\d+)-(\d+))\/(\d+)$/.exec(String(req.headers['content-range'] ?? ''));
    if (req.method !== 'PUT' || !upload || !range) { reply(404); return; }
    const state = () => {
      if (upload.held.length < upload.total) { reply(308, upload.held.length ? { Range: `bytes=0-${upload.held.length - 1}` } : {}); return; }
      upload.file ??= path.join(dir, `subido-${upload.id}.mp4`);
      fs.writeFileSync(upload.file, upload.held);
      json(200, { id: `video-de-prueba-${upload.id}` });
    };
    if (range[1] === '*') { seen.asks++; req.resume(); req.on('end', state); return; }
    const first = Number(range[2]);
    upload.pieces.push(range[1]);
    const chunks = [];
    let arrived = 0, cut = false;
    req.on('data', (chunk) => {
      if (cut) return;
      chunks.push(chunk); arrived += chunk.length;
      if (cutsLeft && upload.id === 1 && arrived >= cutAfterBytes) {
        cut = true; cutsLeft--; seen.cuts++;
        // Se queda con lo llegado, como Google, y corta la conexión sin responder.
        if (first === upload.held.length) upload.held = Buffer.concat([upload.held, Buffer.concat(chunks).subarray(0, Math.floor(arrived / KEPT_UNIT) * KEPT_UNIT)]);
        req.socket.destroy();
      }
    });
    req.on('end', () => {
      if (cut) return;
      if (first !== upload.held.length) { json(400, { error: { errors: [{ reason: 'invalidRange' }] } }); return; }
      upload.held = Buffer.concat([upload.held, ...chunks]);
      state();
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });

  return {
    uploads, seen,
    chromeArgs: [
      `--host-resolver-rules=MAP accounts.google.com 127.0.0.1:${port},MAP www.googleapis.com 127.0.0.1:${port}`,
      '--ignore-certificate-errors', '--disable-quic',
    ],
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}
