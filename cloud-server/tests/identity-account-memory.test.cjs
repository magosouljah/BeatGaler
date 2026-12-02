'use strict';

// E5 · P8-A. Runs the common port suite against the memory adapter. The memory adapter has no locks: lock order,
// waits and races are out of its reach (PostgreSQL in P9-B).
const { defineAccountContract } = require('./identity-account-contract.cjs');
const { createMemoryFixture } = require('./helpers/identity-memory.cjs');

defineAccountContract({ name: 'memory', create: createMemoryFixture });
