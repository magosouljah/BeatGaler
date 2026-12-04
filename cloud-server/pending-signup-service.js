'use strict';

function createPendingSignupService({ sessions, activate }) {
  const accounts = sessions.accounts;

  async function progress(input, result) {
    if (!result.verified || !['VERIFIED', 'RETRYABLE', 'ACTIVATING', 'PROVISIONING'].includes(result.status)) return result;
    return { ...result, ...await activate(input) };
  }

  return {
    async register(input) {
      const result = await accounts.register(input);
      if (!result.created) return result;
      if (result.status) return result;
      const { signup_id: signupId, continuation } = result;
      try {
        const status = await accounts.signupStatus({ signupId, continuation });
        return { ...status, ...result };
      } catch (error) {
        // An overlapping recovery may have rotated the continuation before the status read.
        if (error?.code === 'SIGNUP_CONTINUATION_INVALID') return { created: false };
        throw error;
      }
    },
    async verify({ challenge, ...input }) {
      return progress(input, await accounts.verifySignup({ ...input, challenge }));
    },
    resend: input => accounts.resendSignup(input),
    async status(input) {
      return progress(input, await accounts.signupStatus(input));
    },
  };
}

module.exports = { createPendingSignupService };
