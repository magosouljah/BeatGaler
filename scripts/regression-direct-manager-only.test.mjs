import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDesktopDirectArchitecture, verifyDirectArchitecture, verifyDirectFactoryReferences } from './regression-direct-manager-only.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cache = new Map();
const read = (...parts) => {
  const name = parts.join('/');
  if (!cache.has(name)) cache.set(name, readFileSync(path.join(root, ...parts), 'utf8'));
  return cache.get(name);
};
const desktopOnly = process.argv.includes("--desktop");
const v1Only = process.argv.includes("--v1");
if (!desktopOnly) assert.doesNotThrow(() => verifyDirectArchitecture(read),
  'la guarda Direct debe recorrer las fuentes presentes aunque haya borrados sin commit');
if (!v1Only) verifyDesktopDirectArchitecture(read);

if (!desktopOnly) {
  const removed = 'cloud-server/borrado.js';
  const added = 'cloud-server/nuevo.js';
  const envExample = 'cloud-server/.env-fixture.js';
  const inventory = (...flags) => flags.includes('--deleted') ? [removed] : [removed, envExample, ...(flags.includes('--others') ? [added] : [])];
  const source = content => (...parts) => {
    const name = parts.join('/');
    assert.notEqual(name, removed, 'la guarda no intenta abrir un archivo borrado');
    assert.notEqual(name, envExample, 'la guarda no abre archivos .env*');
    return name === added ? content : read(...parts);
  };
  assert.doesNotThrow(() => verifyDirectFactoryReferences(source(''), inventory));
  assert.throws(() => verifyDirectFactoryReferences(source('createDirectTransportControl({});'), inventory),
    /nuevo\.js references createDirectTransportControl/, 'la guarda detecta referencias en fuentes nuevas sin commit');
}

// In-memory mutations: prove the guards reject plausible regressions without
// ever modifying runtime sources or contacting Telegram/PostgreSQL.
const mutations = [
  ['missing MASTER creation boundary', 'cloud-server/master-storage.js',
    'async function createPrivateUserStorageGroup(', 'async function renamedVaultCreation(', /function boundary createPrivateUserStorageGroup/],
  ['permanent token in PostgreSQL public bot state', 'cloud-server/direct-persistent-assignment-runtime.js',
    'id: String(bot.id),', 'id: String(bot.id), token: bot.token,', /whitelist public identity\/state/],
  ['existing ownership falls through', 'cloud-server/direct-vault-assignment.js',
    "        return assignmentFromRow(current);", "        assignmentFromRow(current);", /Existing ownership must return/],
  ['lease load replaces persistent counts', 'cloud-server/direct-vault-assignment.js',
    'LEFT JOIN vaults v ON v.transport_bot_id=tb.id', 'LEFT JOIN direct_leases v ON v.bot_id=tb.id', /Persistent assignment lost/],
  ['SQL comment cannot preserve candidate ordering', 'cloud-server/direct-vault-assignment.js',
    'ORDER BY COUNT(v.id) ASC,tb.id ASC', 'ORDER BY tb.id DESC /* ORDER BY COUNT(v.id) ASC,tb.id ASC */', /Persistent assignment lost ORDER BY/],
  ['legacy migration bulk assigns ownership', 'cloud-server/migrations/0010_persistent_transport_assignment.sql',
    'COMMIT;', "UPDATE vaults SET transport_bot_id='Bot01';\nCOMMIT;", /nullable without a default or bulk assignment/],
  ['cleanup reaches a membership-removing helper', 'cloud-server/direct-transport-control.js',
    'function deleteLease(sessionId) {', 'function deleteLease(sessionId) {\n  decommissionVaultMembership({ sessionId });', /Ephemeral cleanup .* reaches decommissionVaultMembership/],
  ['kick moves into normal cleanup', 'cloud-server/direct-transport-control.js',
    "async function cleanupLease(leaseInput, { reason = 'session_end' } = {}) {",
    "async function cleanupLease(leaseInput, { reason = 'session_end' } = {}) {\n  await kickAndUnban(master, vault, bot);", /Ephemeral cleanup .* reaches kickAndUnban/],
  ['repair holds a transaction during Telegram', 'cloud-server/postgres-external-wait.js',
    "const client = await pool.connect();", "const client = await pool.connect();\n  await client.query('BEGIN');", /without an open SQL transaction/],
  ['repair uses a transaction lock during Telegram', 'cloud-server/postgres-external-wait.js',
    "'SELECT pg_advisory_lock(' + hash + ')'", "'SELECT pg_advisory_xact_lock(' + hash + ')'", /without an open SQL transaction/],
  ['session lock is never released', 'cloud-server/postgres-external-wait.js',
    "'SELECT pg_advisory_unlock(' + hash + ')'", "'SELECT 1'", /release its session advisory lock/],
  ['membership runs outside the session lock', 'cloud-server/direct-vault-assignment.js',
    'return this.withExternalLock(lockKey, () => callback());', 'return callback();', /call this\.withExternalLock/],
  ['membership lock holds the main pool', 'cloud-server/direct-vault-assignment.js',
    'createExternalWaitLock(requiredPool(externalWaitPool)', 'createExternalWaitLock(requiredPool(pool)', /external wait pool/],
  ['assignment runtime loses the external wait pool', 'cloud-server/server.js',
    'directPersistentAssignments.configure({ pool, externalWaitPool });', 'directPersistentAssignments.configure({ pool });', /external wait pool/],
  ['pin permission removed', 'cloud-server/direct-transport-control.js',
    'pinMessages: false,', 'pinMessages: true,', /pinMessages must remain disabled for the Direct bot/],
  ['delete permission removed', 'cloud-server/direct-transport-control.js',
    'deleteMessages: false,', 'deleteMessages: true,', /deleteMessages must remain disabled for the Direct bot/],
  ['INDEX upload call becomes a comment', 'src-tauri/direct-transport/transport-helper.source.mjs',
    'const sent = await sendDocument(filePath, "beatgaler-library.json", INDEX_CAPTION);', 'const sent = fakeUpload(filePath); /* sendDocument(filePath, "beatgaler-library.json", INDEX_CAPTION) */', /call sendDocument/],
  ['permanent token crosses HTTP boundary', 'cloud-server/productive-temp-auth-boundary.js',
    '    bot_token: _botToken,', '    // bot_token: _botToken,', /must strip bot_token/],
  // T25 removed the legacy repair dispatch and lease-releasing stop route.
  // See REVISIONES/M0.2-INVESTIGACION-MUTACIONES.md for both retired mutations.
  ['catalog handle skips authenticate', 'cloud-server/catalog/routes.js',
    'const user = authenticate(req, res);', "const user = { id: 'untrusted' };", /call authenticate/],
  ['second Direct control instance in the server', 'cloud-server/server-core.js',
    'const directTransport = require("./direct-transport-control");', 'const directTransport = require("./direct-transport-control");\nconst extraControl = directTransport.createDirectTransportControl({});', /server-core\.js references createDirectTransportControl/],
  ['second Direct control instance inside its module', 'cloud-server/direct-transport-control.js',
    'const { enabled, poolStatus } = createDirectTransportControl({', 'createDirectTransportControl({});\nconst { enabled, poolStatus } = createDirectTransportControl({', /Expected exactly one call createDirectTransportControl/],
  ['missing Rust shutdown boundary', 'src-tauri/src/commands.rs',
    'fn kill_direct_runtime_without_releasing(', 'fn renamed_shutdown(', /Missing or ambiguous source boundaries/],
];

const selectedMutations = mutations.filter(([, filename]) => {
  const desktop = filename.startsWith("src-tauri/");
  return desktop ? !v1Only : !desktopOnly;
});
for (const [label, filename, original, replacement, expected] of selectedMutations) {
  const verify = filename.startsWith("src-tauri/") ? verifyDesktopDirectArchitecture : verifyDirectArchitecture;
  const source = read(...filename.split('/'));
  const anchor = source.indexOf(original);
  assert.notEqual(anchor, -1, `${label}: mutation anchor must exist`);
  assert.equal(source.indexOf(original, anchor + 1), -1, `${label}: mutation anchor must be unique`);
  const changed = source.replace(original, replacement);
  assert.throws(() => verify((...parts) => parts.join('/') === filename ? changed : read(...parts)), expected, label);
}
console.log(`PASS Direct persistent guard mutation checks: ${selectedMutations.length} unsafe changes rejected; original sources pass.`);
