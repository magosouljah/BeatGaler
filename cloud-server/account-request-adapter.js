'use strict';

function asyncRoute(handler) {
  return async function runRoute(req, res, next) {
    let passedControl = false;
    function passControl(error) {
      if (passedControl) {
        if (error) console.error('ACCOUNT_ROUTE_ERROR_AFTER_NEXT');
        return;
      }
      passedControl = true;
      return next(error);
    }

    try {
      return await handler(req, res, passControl);
    } catch (error) {
      // Express reserves these values for routing, so a rejection with one still needs an Error.
      const failure = !error || error === 'route' || error === 'router'
        ? new Error('Account route failed.', { cause: error })
        : error;
      return passControl(failure);
    }
  };
}

// Each route supplies selectors and decoders for its already-decoded inputs.
// Publish all validated data together so a failing field cannot leave partial input.
function validationPhase(fields, reject) {
  return asyncRoute((req, res, next) => {
    const validated = {};
    try {
      for (const [name, { read, decode }] of Object.entries(fields)) {
        Object.defineProperty(validated, name, { value: decode(read(req)), enumerable: true });
      }
    } catch (error) {
      if (error?.code !== 'IDENTITY_INPUT_INVALID') throw error;
      return reject(req, res, error);
    }
    req.accountInput = Object.freeze({ ...req.accountInput, ...validated });
    return next();
  });
}

function createAccountRequestAdapter({ early, body, reject }) {
  return { phaseA: validationPhase(early, reject), phaseB: validationPhase(body, reject) };
}

module.exports = { asyncRoute, createAccountRequestAdapter };
