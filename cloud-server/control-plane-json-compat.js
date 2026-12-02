'use strict';

const path = require('path');
const { assertWithoutVaults, installVirtualIdentity } = require('./identity-store');

function normalize(filePath) {
  return path.resolve(String(filePath));
}

function serialize(value) {
  return JSON.stringify(value, null, 2);
}

function installLegacyJsonCompatibility({ fsModule, runtime, authPath, persistentPath, initialAuth, initialPersistent, saveIdentitySnapshot }) {
  if (!fsModule) throw new Error('fsModule is required.');
  if (!runtime) throw new Error('PostgreSQL runtime is required.');

  const auth = normalize(authPath);
  const persistent = normalize(persistentPath);
  const authTmp = `${auth}.tmp`;
  const tracked = new Set([auth, persistent, authTmp]);
  const staged = new Map();
  const current = new Map([
    [auth, serialize(initialAuth)],
    [persistent, serialize(initialPersistent)],
  ]);
  const identity = installVirtualIdentity(fsModule, auth, current.get(auth), () => staged.has(auth));

  const originals = {
    existsSync: fsModule.existsSync,
    readFileSync: fsModule.readFileSync,
    writeFileSync: fsModule.writeFileSync,
    renameSync: fsModule.renameSync,
  };

  function trackedPath(filePath) {
    const resolved = normalize(filePath);
    return tracked.has(resolved) ? resolved : null;
  }

  fsModule.existsSync = function existsSync(filePath) {
    const resolved = trackedPath(filePath);
    if (resolved) return resolved === auth || resolved === persistent || staged.has(resolved);
    return originals.existsSync.apply(this, arguments);
  };

  fsModule.readFileSync = function readFileSync(filePath, options) {
    const resolved = trackedPath(filePath);
    if (!resolved) return originals.readFileSync.apply(this, arguments);
    const value = staged.has(resolved) ? staged.get(resolved) : current.get(resolved);
    if (value == null) throw Object.assign(new Error(`ENOENT: no such virtual control-plane file, open '${resolved}'`), { code: 'ENOENT' });
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return encoding ? Buffer.from(value, 'utf8').toString(encoding) : Buffer.from(value, 'utf8');
  };

  // The virtual snapshots hold decrypted secrets. Only the exact `.tmp` of the accounts is virtual;
  // any other sibling would be a physical copy, so reject it before writing (X123).
  // Nothing writes the persistent state since E3, not even through its `.tmp`.
  function assertWritable(filePath) {
    const resolved = normalize(filePath);
    if (!resolved.startsWith(`${auth}.`) && resolved !== persistent && !resolved.startsWith(`${persistent}.`)) return;
    throw Object.assign(new Error(`Refusing to write a physical control-plane copy: ${path.basename(resolved)}`), {
      code: 'CONTROL_PLANE_PHYSICAL_WRITE_BLOCKED',
    });
  }

  fsModule.writeFileSync = function writeFileSync(filePath, data, options) {
    const resolved = trackedPath(filePath);
    if (!resolved || resolved === persistent) {
      assertWritable(filePath);
      return originals.writeFileSync.apply(this, arguments);
    }
    const encoding = typeof options === 'string' ? options : options?.encoding || 'utf8';
    const value = Buffer.isBuffer(data) ? data.toString(encoding) : String(data);
    // Validate before accepting a virtual write. A malformed in-memory snapshot
    // must fail synchronously instead of poisoning PostgreSQL later. So must a vault, before any copy changes.
    assertWithoutVaults(JSON.parse(value));
    staged.set(resolved, value);
    return undefined;
  };

  function promote(from, to) {
    if (!staged.has(from)) {
      throw new Error(`Virtual control-plane temp state is missing: ${from}`);
    }
    const raw = staged.get(from);
    const parsed = JSON.parse(raw);
    current.set(to, raw);
    staged.delete(from);
    return parsed;
  }

  function commitAuth() {
    const parsed = promote(authTmp, auth);
    identity.commit(parsed);
    return saveIdentitySnapshot ? saveIdentitySnapshot(parsed) : runtime.saveAuthSnapshot(parsed);
  }

  fsModule.renameSync = function renameSync(oldPath, newPath) {
    const from = trackedPath(oldPath);
    const to = trackedPath(newPath);
    if (from === authTmp && to === auth) {
      commitAuth();
    } else if (from === persistent || to === persistent) {
      assertWritable(persistent);
    } else return originals.renameSync.apply(this, arguments);
  };

  function uninstall() {
    identity.uninstall();
    fsModule.existsSync = originals.existsSync;
    fsModule.readFileSync = originals.readFileSync;
    fsModule.writeFileSync = originals.writeFileSync;
    fsModule.renameSync = originals.renameSync;
  }
  return Object.assign(uninstall, { readIdentity: identity.read, commitAuth });
}

function installExpressDurabilityBarrier(expressModule, runtime, { logger = console } = {}) {
  if (!expressModule?.response?.send) throw new Error('Express response prototype is unavailable.');
  const response = expressModule.response;
  const originalSend = response.send;

  response.send = function beatGalerDurableSend(body) {
    if (this.locals?.beatGalerDurabilityBypass) {
      return originalSend.call(this, body);
    }
    const res = this;
    let sending = false;
    // Close the connection only if this response failed halfway. Never cut off another one that is already going out.
    const abandon = () => {
      if (!res.writableEnded && (sending || !res.headersSent)) res.destroy();
    };
    void runtime.flush().then(() => {
      if (res.destroyed || res.headersSent || res.writableEnded) return;
      sending = true;
      originalSend.call(res, body);
    }).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      logger.error('[postgres] control-plane durability barrier failed:', error?.message || error);
      if (res.headersSent) return abandon();
      sending = true;
      res.removeHeader('Set-Cookie'); // They belong to the discarded response.
      res.statusCode = 503;
      res.locals = res.locals || {};
      res.locals.beatGalerDurabilityBypass = true;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      originalSend.call(res, JSON.stringify({ error: 'Control-plane persistence unavailable. Request was not acknowledged.' }));
      return undefined;
    }).catch(abandon); // X139: not even the failure can be sent.
    return res;
  };

  return function uninstall() {
    response.send = originalSend;
  };
}

module.exports = {
  installLegacyJsonCompatibility,
  installExpressDurabilityBarrier,
};
