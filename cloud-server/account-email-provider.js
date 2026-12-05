'use strict';

// Elige el proveedor del correo de cuentas. Explícito, sin conmutación automática (reenviar por otro proveedor tras un
// fallo ambiguo duplicaría códigos). BEATGALER_MAIL_PROVIDER=resend|ses; sin valor: Resend si hay RESEND_API_KEY, si no SES.
const { requiredEnv } = require('./runtime-env');
const { createSesEmailNotifier } = require('./account-email-ses');
const { createResendEmailNotifier } = require('./account-email-resend');

function mailProviderName(env) {
  const chosen = String(env.BEATGALER_MAIL_PROVIDER || '').trim().toLowerCase();
  if (chosen === 'resend' || chosen === 'ses') return chosen;
  if (chosen) throw new Error('BEATGALER_MAIL_PROVIDER must be resend or ses.');
  return String(env.RESEND_API_KEY || '').trim() ? 'resend' : 'ses';
}

function createAccountEmailNotifier({ env = requiredEnv(), ...deps } = {}) {
  return mailProviderName(env) === 'resend'
    ? createResendEmailNotifier({ env, requestImpl: deps.resendRequestImpl })
    : createSesEmailNotifier({ env, ...deps.ses });
}

module.exports = { mailProviderName, createAccountEmailNotifier };
