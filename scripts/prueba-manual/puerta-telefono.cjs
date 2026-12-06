'use strict';
// Puerta para probar desde un teléfono de la misma red (`node scripts/prueba-manual.cjs --telefono`).
// Escucha HTTPS en la red local y reenvía a la Web de la prueba, que sigue en 127.0.0.1; bajo /__telegram reenvía al
// Telegram falso y, en /__correo, a la bandeja de correo falsa (para leer los códigos desde el teléfono). HTTPS hace falta porque, fuera de 127.0.0.1, el navegador solo da almacenamiento y bloqueos a páginas
// seguras. El certificado se crea al arrancar, vale unos días y vive en el directorio desechable de la prueba.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TELEGRAM_PREFIX = '/__telegram';
const MAIL_PATH = '/__correo';
const VIRTUAL = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|Loopback|Docker|Bluetooth/i;
const rank = address => (address.startsWith('192.168.') ? 0 : address.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(address) ? 2 : 9);

/** Las direcciones de este PC en la red local, la más probable primero. */
function lanAddresses() {
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, list]) => (list || []).filter(entry => entry.family === 'IPv4' && !entry.internal).map(entry => entry.address))
    .filter(address => rank(address) < 9)
    .sort((a, b) => rank(a) - rank(b));
}

function findOpenssl() {
  const names = process.platform === 'win32' ? ['openssl.exe'] : ['openssl'];
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  // Git para Windows trae openssl aunque no esté en el PATH de PowerShell.
  for (const dir of [...dirs]) if (/[\\/]Git[\\/]cmd[\\/]?$/i.test(dir)) dirs.push(path.join(dir, '..', 'mingw64', 'bin'), path.join(dir, '..', 'usr', 'bin'));
  dirs.push('C:\\Program Files\\Git\\mingw64\\bin', 'C:\\Program Files\\Git\\usr\\bin');
  for (const dir of dirs) for (const name of names) { const file = path.join(dir, name); if (fs.existsSync(file)) return file; }
  return null;
}

/** Un certificado propio para esas direcciones. El teléfono avisará de que no lo conoce: es lo esperado. */
function certificate(dir, addresses) {
  const openssl = findOpenssl();
  if (!openssl) throw new Error('hace falta openssl para --telefono (viene con Git para Windows).');
  const key = path.join(dir, 'telefono.key'); const cert = path.join(dir, 'telefono.crt');
  const names = ['IP:127.0.0.1', ...addresses.map(address => `IP:${address}`)].join(',');
  const made = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '7', '-keyout', key, '-out', cert,
    '-subj', '/CN=BeatGaler prueba local', '-addext', `subjectAltName=${names}`], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (made.status !== 0) throw new Error(`no se pudo crear el certificado: ${String(made.stderr || made.error || '').trim().split('\n').pop()}`);
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

/**
 * Abre la puerta. `web`, `telegram` y `mail` son los puertos locales de la prueba. Devuelve las direcciones que abrir y `close`.
 */
function openPhoneDoor({ dir, port, web, telegram, mail }) {
  const addresses = lanAddresses();
  if (!addresses.length) throw new Error('este PC no tiene dirección en una red local (¿wifi apagado?).');
  const localOrigin = `http://127.0.0.1:${web}`;
  const route = url => (url === MAIL_PATH ? { port: mail, path: '/correo' }
    : url === TELEGRAM_PREFIX || url.startsWith(`${TELEGRAM_PREFIX}/`) ? { port: telegram, path: url.slice(TELEGRAM_PREFIX.length) || '/' }
    : { port: web, path: url });
  // La Web y el Cloud de la prueba solo conocen su dirección local: se les presenta la petición como si viniera de ahí.
  const headersFor = (request, target) => {
    const headers = { ...request.headers, host: `127.0.0.1:${target.port}` };
    if (headers.origin) headers.origin = localOrigin;
    if (headers.referer) headers.referer = headers.referer.replace(/^https:\/\/[^/]+/, localOrigin);
    return headers;
  };
  const server = https.createServer(certificate(dir, addresses), (request, response) => {
    const target = route(request.url);
    const forward = http.request({ host: '127.0.0.1', port: target.port, method: request.method, path: target.path, headers: headersFor(request, target) }, answer => {
      response.writeHead(answer.statusCode || 502, answer.headers);
      answer.pipe(response);
    });
    forward.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.pipe(forward);
  });
  // La recarga en caliente de la Web usa un WebSocket: se pasa tal cual.
  server.on('upgrade', (request, socket, head) => {
    const target = route(request.url);
    const upstream = net.connect(target.port, '127.0.0.1', () => {
      const lines = Object.entries(headersFor(request, target)).flatMap(([name, value]) => [].concat(value).map(one => `${name}: ${one}`));
      upstream.write(`${request.method} ${target.path} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    const end = () => { socket.destroy(); upstream.destroy(); };
    socket.on('error', end); upstream.on('error', end);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => resolve({
      urls: addresses.map(address => `https://${address}:${port}`),
      close: () => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()); }),
    }));
  });
}

module.exports = { openPhoneDoor, TELEGRAM_PREFIX, MAIL_PATH };
