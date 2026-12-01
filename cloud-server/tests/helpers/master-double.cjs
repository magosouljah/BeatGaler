'use strict';

const { withMasterDeadline } = require('../../master-storage-transport');

// Doble de `createPrivateUserStorageGroup` con su orden real: busca, pide autorización con un plazo y envía una sola vez.
// `search(id)` devuelve el grupo que ya existe, si lo hay. `send(id, title)` es el único envío y su respuesta. `sealed(id)`
// se espera si no hay autorización, cuando ya no se puede enviar nada.
function createMasterDouble({ search = async () => null, send, sealed = async () => {}, callbackMs = 15_000 }) {
  return async function createPrivateUserStorageGroup({ username, accountId, beforeSend }) {
    const found = await search(accountId);
    if (found) return found;
    try {
      await withMasterDeadline('callback', { callback: callbackMs }, signal => beforeSend({ signal }));
    } catch (error) {
      if (error?.code === 'MASTER_DEADLINE_EXCEEDED') error.creationOutcome = 'not_sent';
      await sealed(accountId);
      throw error;
    }
    const title = `${username} [BG:${accountId}]`;
    return { title, ...await send(accountId, title) };
  };
}

module.exports = { createMasterDouble };
