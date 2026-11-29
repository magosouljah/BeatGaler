'use strict';

function createDirectFixture(options) {
  const flag = process.env.BEATGALER_DIRECT_TRANSPORT;
  process.env.BEATGALER_DIRECT_TRANSPORT = 'false';
  let createDirectTransportControl;
  try {
    ({ createDirectTransportControl } = require('../../direct-transport-control'));
  } finally {
    if (flag === undefined) delete process.env.BEATGALER_DIRECT_TRANSPORT;
    else process.env.BEATGALER_DIRECT_TRANSPORT = flag;
  }

  let sweep;
  const control = createDirectTransportControl({
    scheduleInterval(callback) {
      sweep = callback;
      return {};
    },
    scheduleTimeout: () => ({}),
    ...options,
  });
  return { ...control, sweep };
}

module.exports = { createDirectFixture };
