'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function writeState(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.authority-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Runtimes ya parcheados: una segunda instalación sobre el mismo runtime no vuelve a parchear.
const installedRuntimes = new WeakSet();

function installLifecyclePasswordAuthority(runtime) {
  if (!runtime?.api || installedRuntimes.has(runtime)) return runtime;
  installedRuntimes.add(runtime);
  const state = runtime.api.state.stateSnapshot();
  const stateFile = runtime.api.state.stateFile;

  // After a restart the durable accounts snapshot already carries the reset
  // password authority. The compatibility override is no longer needed.
  let startupChanged = false;
  const startup = runtime.api.state.accountsSnapshot();
  for (const [userId, override] of Object.entries(state.password_overrides || {})) {
    const user = startup.users.find(row => String(row?.id || '') === String(userId));
    if (user && String(user.passwordHash || '') === String(override?.passwordHash || '')) {
      delete state.password_overrides[userId];
      startupChanged = true;
    }
  }
  if (startupChanged) writeState(stateFile, state);

  // X130/X131: from here on, only an accepted reset or change replaces an override (account-lifecycle). A different
  // hash in a snapshot is never proof of a newer password: memory and an adopted row can be several changes old.
  return runtime;
}

module.exports = { installLifecyclePasswordAuthority };
