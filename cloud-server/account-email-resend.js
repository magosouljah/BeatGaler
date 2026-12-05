'use strict';

// Resend: proveedor principal del correo transaccional de cuentas. SES queda como alternativo (account-email-ses.js).
// Reutiliza las mismas plantillas. La API Key llega por entorno desde AWS Secrets Manager (deploy/aws/beatgaler-start.sh);
// nunca se registra ni aparece en errores, y el código de seguridad tampoco (solo estado HTTP y código).

const https = require('node:https');
const { requiredEnv } = require('./runtime-env');
const { renderAccountEmail } = require('./account-email-ses');

const RESEND_HOST = 'api.resend.com';
const RESEND_PATH = '/emails';
const DEFAULT_FROM = 'BeatGaler <no-reply@beatgaler.com>';
const IDEMPOTENCY_KEY_MAX = 256;

function resendFailure(code, message, statusCode) {
  const error = new Error(message);
  error.code = code;
  if (statusCode) error.statusCode = statusCode;
  return error;
}

function resolveResendConfig(env = requiredEnv()) {
  return {
    apiKey: String(env.RESEND_API_KEY || '').trim(),
    from: String(env.BEATGALER_MAIL_FROM || '').trim() || DEFAULT_FROM,
  };
}

function sendHttps(requestImpl, { apiKey, body, idempotencyKey, signal }) {
  return new Promise((resolve, reject) => {
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'User-Agent': 'beatgaler-cloud/1',
    };
    // Mismo mensaje lógico = misma clave: un reintento tras un tiempo de espera no duplica el correo.
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const request = requestImpl({ hostname: RESEND_HOST, path: RESEND_PATH, method: 'POST', headers, timeout: 10000, signal }, response => {
      let size = 0;
      response.on('data', chunk => { size += chunk.length; });
      response.on('end', () => {
        const status = Number(response.statusCode || 0);
        if (status >= 200 && status < 300) return resolve({ ok: true, status });
        reject(resendFailure('RESEND_SEND_FAILED', `Resend rejected the account email request (${status || 'unknown'}).`, status || 503));
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(resendFailure('RESEND_TIMEOUT', 'Resend request timed out.')));
    request.on('error', reject);
    request.write(body);
    request.end();
  });
}

function createResendEmailNotifier({ env = requiredEnv(), requestImpl = https.request } = {}) {
  const { apiKey, from } = resolveResendConfig(env);
  if (!apiKey) {
    if (String(env.NODE_ENV || '') === 'production') {
      throw resendFailure('RESEND_CONFIG_REQUIRED', 'Production account email through Resend requires RESEND_API_KEY.');
    }
    return null;
  }
  return async ({ kind, to, token, expires_at: expiresAt, idempotency_key: idempotencyKey }, { signal } = {}) => {
    const target = String(to || '').trim();
    if (!target) throw resendFailure('RESEND_DESTINATION_REQUIRED', 'Resend account email destination is required.');
    const content = renderAccountEmail(kind, token, expiresAt);
    const body = JSON.stringify({
      from,
      to: [target],
      subject: content.subject,
      text: content.text,
      html: content.html,
      tags: [{ name: 'beatgaler_template', value: content.template_name }],
    });
    const key = idempotencyKey ? `beatgaler-mail-${String(idempotencyKey)}`.slice(0, IDEMPOTENCY_KEY_MAX) : null;
    await sendHttps(requestImpl, { apiKey, body, idempotencyKey: key, signal });
    return { delivered: true, provider: 'resend', template: content.template_name };
  };
}

module.exports = { DEFAULT_FROM, resolveResendConfig, createResendEmailNotifier };
