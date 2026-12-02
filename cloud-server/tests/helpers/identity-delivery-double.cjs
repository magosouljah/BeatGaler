'use strict';

const cancellableStates = new Set(['PENDING', 'SENDING', 'RETRYABLE']);

function createDeliveryDouble(initialRows = []) {
  let committed = new Map(initialRows.map(row => [row.id, structuredClone(row)]));

  async function transact(work) {
    const tx = structuredClone(committed);
    const result = await work(tx);
    committed = tx;
    return result;
  }

  function enqueue(tx, delivery) {
    const { id } = delivery;
    if (tx.has(id)) throw new Error('Duplicate delivery ID');
    tx.set(id, { ...structuredClone(delivery), state: 'PENDING', claimId: null, claimUntil: null });
    return { id };
  }

  function cancelDeliveries(tx, { userId, signupId, kind, subjectRef }) {
    if ((userId == null) === (signupId == null)) {
      throw new Error('Delivery cancellation requires exactly one owner');
    }
    let count = 0;
    for (const row of tx.values()) {
      const matchesOwner = userId != null ? row.userId === userId : row.signupId === signupId;
      if (!matchesOwner || !cancellableStates.has(row.state)) continue;
      if ((kind != null && row.kind !== kind) || (subjectRef != null && row.subjectRef !== subjectRef)) continue;
      row.state = 'CANCELLED';
      row.claimId = null;
      row.claimUntil = null;
      count += 1;
    }
    return count;
  }

  return { transact, enqueue, cancelDeliveries, snapshot: () => structuredClone([...committed.values()]) };
}

module.exports = { createDeliveryDouble };
