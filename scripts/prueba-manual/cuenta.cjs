'use strict';
// Prueba manual: página «Acciones de cuenta» para los flujos del servidor que la Web de esta versión no muestra
// (códigos de recuperación, sesiones abiertas, cerrar todas, exportar y borrar la cuenta). Usa la sesión del navegador:
// las cookies de 127.0.0.1 valen en cualquier puerto, y /api reenvía al Cloud solo estas rutas POST, como el proxy de Vite.
const http = require('node:http');

const ROUTES = new Set(['/auth/account', '/auth/reauth', '/auth/sessions', '/auth/sessions/revoke-all',
  '/auth/mfa/recovery/regenerate', '/auth/account/export', '/auth/account/delete']);

function proxyAccount(req, res, route, cloudPort) {
  if (req.method !== 'POST' || !ROUTES.has(route)) {
    res.writeHead(404);
    return res.end();
  }
  const upstream = http.request({ host: '127.0.0.1', port: cloudPort, method: 'POST', path: route,
    headers: { ...req.headers, host: `127.0.0.1:${cloudPort}` } }, answer => {
    res.writeHead(answer.statusCode, answer.headers);
    answer.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(upstream);
}

const PAGE = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Acciones de cuenta (prueba)</title>
<style>body{font-family:system-ui,Arial;margin:2rem auto;max-width:42rem;background:#111;color:#eee}section{border:1px solid #444;border-radius:8px;padding:.5rem 1rem;margin:1rem 0}
input{padding:.4rem;margin:.2rem 0;width:15rem}button{padding:.4rem .8rem;margin:.2rem .2rem .2rem 0}pre{white-space:pre-wrap;background:#222;padding:.5rem;border-radius:6px}</style></head><body>
<h1>Acciones de cuenta (prueba manual)</h1>
<p>Usa la sesión que tengas abierta en la app (<a id="app" style="color:#9cf">ábrela</a> e inicia sesión primero). Estas acciones no tienen botón en la Web de esta versión.</p>
<section><h2>Sesión</h2><p id="who">…</p><button onclick="who()">Actualizar</button></section>
<section><h2>1. Confirmar identidad</h2><p>Exportar, borrar y regenerar códigos lo piden. Cada confirmación vale para una sola acción y unos minutos.</p>
<input id="pw" type="password" placeholder="Contraseña"> <input id="code" placeholder="Código 2FA o de recuperación (si lo tienes)">
<br><button onclick="reauth()">Confirmar</button> <span id="permit"></span></section>
<section><h2>2. Acciones</h2>
<button onclick="run('/auth/sessions')">Ver sesiones abiertas</button>
<button onclick="run('/auth/sessions/revoke-all')">Cerrar TODAS las sesiones</button>
<button onclick="run('/auth/mfa/recovery/regenerate', true)">Nuevos códigos de recuperación</button>
<button onclick="exportar()">Exportar mis datos</button>
<button onclick="borrar()">Borrar mi cuenta</button></section>
<pre id="out"></pre>
<script>
let permit = '';
document.getElementById('app').href = location.protocol + '//' + location.hostname + ':' + (Number(location.port) - 2) + '/gallery';
const csrf = () => decodeURIComponent((document.cookie.split('; ').find(c => c.startsWith('__Host-beatgaler_csrf=')) || '').split('=').slice(1).join('='));
const show = v => { document.getElementById('out').textContent = typeof v === 'string' ? v : JSON.stringify(v, null, 2); };
async function api(path, body = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-BeatGaler-Client': 'web', 'X-BeatGaler-CSRF': csrf() };
  if (permit) headers['X-BeatGaler-Reauth'] = permit;
  const r = await fetch('/api' + path, { method: 'POST', headers, body: JSON.stringify(body), credentials: 'same-origin' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error || 'Error') + ' (' + r.status + (j.code ? ' ' + j.code : '') + ')');
  return j;
}
async function who() {
  try { const j = await api('/auth/account'); document.getElementById('who').textContent = 'Sesión de ' + j.user.email + (j.user.mfa_enabled ? ' · 2FA activo' : ''); }
  catch (e) { document.getElementById('who').textContent = 'Sin sesión: ' + e.message; }
}
async function reauth() {
  try { const j = await api('/auth/reauth', { password: document.getElementById('pw').value, mfaCode: document.getElementById('code').value.trim() });
    permit = j.reauth_token || ''; document.getElementById('permit').textContent = permit ? 'Identidad confirmada.' : 'Sin permiso.'; }
  catch (e) { document.getElementById('permit').textContent = e.message; }
}
// Cada confirmación vale para UNA acción sensible: tras usarla hay que confirmar de nuevo.
function spent() { permit = ''; document.getElementById('permit').textContent = 'Usada: confirma de nuevo para otra acción.'; }
async function run(path, sensitive) { try { show(await api(path)); if (sensitive) spent(); } catch (e) { show(e.message); } who(); }
async function exportar() {
  try { const j = await api('/auth/account/export'); show(j); spent();
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' })), download: 'beatgaler-export.json' });
    a.click(); } catch (e) { show(e.message); }
}
async function borrar() {
  if (!confirm('¿Borrar la cuenta? No se puede deshacer.')) return;
  try { show(await api('/auth/account/delete')); spent(); } catch (e) { show(e.message); } who();
}
who();
</script></body></html>`;

module.exports = { proxyAccount, accountPage: () => PAGE };
