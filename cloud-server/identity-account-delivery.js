'use strict';

function createDeliveryPreparer({ encrypt, createId }) {
  return function prepareDelivery({
    kind, userId = null, signupId = null, subjectRef, destinationHash,
    publicPayload = {}, secretPayload, expiresAt = null,
  }) {
    const id = createId();
    const { ciphertext, nonce, keyVersion } = encrypt(JSON.stringify(secretPayload), {
      aad: `auth-delivery:${id}`,
    });

    return {
      id,
      kind,
      userId,
      signupId,
      subjectRef,
      destinationHash,
      publicPayload: structuredClone(publicPayload),
      secret: {
        ciphertext: ciphertext.toString('base64'),
        nonce: nonce.toString('base64'),
        keyVersion,
      },
      expiresAt,
    };
  };
}

module.exports = { createDeliveryPreparer };
