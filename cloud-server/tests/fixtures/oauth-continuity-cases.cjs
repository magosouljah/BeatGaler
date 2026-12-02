'use strict';

const epoch = 'a'.repeat(32);
const otherEpoch = 'b'.repeat(32);
const snapshot = '9007199254740993:9007199254740999:9007199254740995';
const owner = { userId: 'account-a', g: '9007199254740993', providerSubject: 'provider-owner' };
const installationId = 'installation-a';
const sessionHash = 'session-a';

const rejectedDelivery = [
  ['autoridad nueva sin onLost', { epoch: otherEpoch }],
  ['época incierta', { epoch: null }],
  ['G posterior distinta', { g: '9007199254740995' }],
  ['sesión revocada', { sessionLive: false }],
  ['sesión ajena', { sessionHash: 'session-b' }],
  ['usuario distinto', { userId: 'account-b' }],
  ['instalación distinta', { installationId: 'installation-b' }],
  ['asociación retirada', { associated: false }],
];

const foreignPoll = [
  ['otro navegador', { proof: undefined }],
  ['cookie ajena', { proof: 'other-cookie' }],
  ['instalación ajena', { installationId: 'installation-b' }],
  ['flujo equivocado', { flowId: 'other-flow' }],
];

module.exports = { epoch, otherEpoch, snapshot, owner, installationId, sessionHash, rejectedDelivery, foreignPoll };
