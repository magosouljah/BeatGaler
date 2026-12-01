'use strict';
// Precarga SOLO para pruebas de arranque (M7.5n-n3b, identity-reader-boot.integration.cjs): al instalarse cada lector de
// identidad imprime `BOOT_IDENTITY_READER <lector> <cutover|other|missing>` según el `readIdentity` que le entrega el
// server.js real (cutover = el mismo puerto que devolvió installLegacyJsonCompatibility). E2: session-security recibe el
// puerto de sesiones e imprime postgres, json o missing. BOOT_IDENTITY_PROBE_STRIP=<lector> retira la inyección antes de
// instalar (simula olvidarla).
// Debe cargarse antes que server.js: los módulos se parchean antes de que server.js/cutover desestructuren sus exports.
const path = require('node:path');

const cloudDir = path.resolve(__dirname, '../..');
const compat = require(path.join(cloudDir, 'control-plane-json-compat.js'));

let cutoverRead = null;
const originalCompat = compat.installLegacyJsonCompatibility;
compat.installLegacyJsonCompatibility = function installLegacyJsonCompatibility(...args) {
  const result = originalCompat.apply(this, args);
  cutoverRead = result?.readIdentity || null;
  return result;
};

const READERS = [
  ['session-security.js', 'installSessionSecurity', 'sessionSecurity', 'sessions'],
  ['http-containment.js', 'installHttpContainment', 'httpContainment'],
  ['account-lifecycle.js', 'installAccountLifecycle', 'accountLifecycle'],
];
for (const [file, name, key, option = 'readIdentity'] of READERS) {
  const mod = require(path.join(cloudDir, file));
  const original = mod[name];
  mod[name] = function probedInstall(ctx, options = {}) {
    const received = options?.[option];
    const status = received === undefined ? 'missing'
      : option === 'sessions' ? (received.json ? 'json' : 'postgres')
        : (cutoverRead && received === cutoverRead ? 'cutover' : 'other');
    console.log(`BOOT_IDENTITY_READER ${key} ${status}`);
    let effective = options;
    if (process.env.BOOT_IDENTITY_PROBE_STRIP === key) {
      effective = { ...options };
      delete effective[option];
    }
    return original.call(this, ctx, effective);
  };
}
