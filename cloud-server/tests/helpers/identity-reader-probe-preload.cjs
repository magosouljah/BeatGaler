'use strict';
// Precarga SOLO para pruebas de arranque (M7.5n-n3b, identity-reader-boot.integration.cjs): al instalarse cada lector de
// identidad imprime `BOOT_IDENTITY_READER <lector> <cutover|other|missing>` según el `readIdentity` que le entrega el
// server.js real (cutover = el mismo puerto que devolvió installLegacyJsonCompatibility). Con
// BOOT_IDENTITY_PROBE_STRIP=<lector> retira ese `readIdentity` antes de instalar (simula olvidar la inyección).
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
  ['session-security.js', 'installSessionSecurity', 'sessionSecurity'],
  ['http-containment.js', 'installHttpContainment', 'httpContainment'],
  ['account-lifecycle.js', 'installAccountLifecycle', 'accountLifecycle'],
];
for (const [file, name, key] of READERS) {
  const mod = require(path.join(cloudDir, file));
  const original = mod[name];
  mod[name] = function probedInstall(ctx, options = {}) {
    const received = options?.readIdentity;
    const status = received === undefined ? 'missing' : (cutoverRead && received === cutoverRead ? 'cutover' : 'other');
    console.log(`BOOT_IDENTITY_READER ${key} ${status}`);
    let effective = options;
    if (process.env.BOOT_IDENTITY_PROBE_STRIP === key) {
      effective = { ...options };
      delete effective.readIdentity;
    }
    return original.call(this, ctx, effective);
  };
}
