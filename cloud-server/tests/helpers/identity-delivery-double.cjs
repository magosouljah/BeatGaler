'use strict';

const cancellableStates = new Set(['PENDING', 'SENDING', 'RETRYABLE']);

function createDeliveryDouble(initialRows = [], { now = () => 0, readCurrent = () => null, markSignupSent } = {}) {
  let committed = new Map(initialRows.map(row => [row.id, structuredClone(row)]));
  let failure;
  let active = false;

  async function transact(work) {
    if (active) throw new Error('Double does not model concurrent transactions');
    active = true;
    const tx = structuredClone(committed);
    try {
      const result = await work(tx);
      const outcome = failure;
      failure = undefined;
      if (!outcome || outcome.applied) committed = tx;
      if (outcome) throw new Error('Uncertain COMMIT');
      return result;
    } finally {
      active = false;
    }
  }

  function enqueue(tx, delivery) {
    const { id } = delivery;
    if (tx.has(id)) throw new Error('Duplicate delivery ID');
    if (delivery.subjectRef != null && [...tx.values()].some(row =>
      row.kind === delivery.kind && row.subjectRef === delivery.subjectRef)) throw new Error('Duplicate delivery intent');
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

  const store = {
    transact,
    lockNext(tx) {
      const at = now();
      return [...tx.values()].find(row =>
        (['PENDING', 'RETRYABLE'].includes(row.state) && (row.availableAt == null || row.availableAt <= at))
        || (row.state === 'SENDING' && (row.claimUntil == null || row.claimUntil <= at)));
    },
    lockById: (tx, id) => tx.get(id),
    readCurrent: (tx, row) => ({ current: readCurrent(row), now: now() }),
    now,
    update: (tx, id, fields) => Object.assign(tx.get(id), fields),
    markSignupSent,
  };

  return {
    transact, enqueue, cancelDeliveries, store,
    clientHeld: () => active,
    doubtNextCommit: applied => { failure = { applied }; },
    snapshot: () => structuredClone([...committed.values()]),
  };
}

module.exports = { createDeliveryDouble };
