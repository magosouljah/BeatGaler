'use strict';

// Los arneses hacen estas peticiones como la Web (decisión del propietario, 2-12): con su cabecera y con las cookies que
// la Web usa en lugar de los campos del cuerpo. Así las pruebas conservan su forma (`token`, `continuation_secret`) y el
// servidor recibe lo mismo que de un navegador. Una cabecera explícita de la prueba manda.
const WEB_ROUTES = /^\/auth\/(login|session|password\/change|register|signup\/(verify|status|resend)|oauth\/(start|poll))$/i;
const SIGNUP_ROUTES = /^\/auth\/signup\/(verify|status|resend)$/i;
const SIGNUP_COOKIE = '__Host-beatgaler_signup';
const SESSION_COOKIE = '__Host-beatgaler_session';

// Cabeceras de la petición. `body`: el objeto que envía la prueba, si lo hay.
function webHeaders(route, headers = {}, body = null) {
  if (!WEB_ROUTES.test(route)) return headers;
  const extra = { 'x-beatgaler-client': 'web' };
  // La Web guarda el alta en su cookie; la prueba la indica en el cuerpo.
  // Solo con valores de texto: una prueba puede enviar tipos inesperados a propósito.
  if (SIGNUP_ROUTES.test(route) && body && typeof body === 'object' && typeof body.signup_id === 'string' && body.signup_id) {
    const secret = typeof body.continuation_secret === 'string' ? body.continuation_secret : '';
    let signup = '';
    try { signup = `${SIGNUP_COOKIE}=${encodeURIComponent(`${body.signup_id}.${secret}`)}`; } catch { /* un navegador no podría guardarla */ }
    if (signup) extra.cookie = [headers.cookie, signup].filter(Boolean).join('; ');
  }
  return { ...extra, ...headers, ...(extra.cookie && !Object.keys(headers).some(name => name.toLowerCase() === 'cookie') ? { cookie: extra.cookie } : {}) };
}

// Completa la respuesta con lo que la Web recibe en sus cookies: la sesión como `token` y el alta como `continuation_secret`.
function webAnswer(route, setCookie, parsed) {
  if (!WEB_ROUTES.test(route) || !parsed || typeof parsed !== 'object') return parsed;
  for (const line of [].concat(setCookie || [])) {
    const [, name, raw] = /^([^=]+)=([^;]*)/.exec(line) || [];
    if (!raw) continue;
    const value = decodeURIComponent(raw);
    if (name === SESSION_COOKIE && !parsed.token) parsed.token = value;
    if (name === SIGNUP_COOKIE && !parsed.continuation_secret && parsed.signup_id && value.startsWith(`${parsed.signup_id}.`)) {
      parsed.continuation_secret = value.slice(parsed.signup_id.length + 1);
    }
  }
  return parsed;
}

function oauthCookie(setCookie) {
  return [].concat(setCookie || []).find(line => line.startsWith('__Host-beatgaler_oauth_'))?.split(';', 1)[0];
}

module.exports = { oauthCookie, WEB_ROUTES, webHeaders, webAnswer };
