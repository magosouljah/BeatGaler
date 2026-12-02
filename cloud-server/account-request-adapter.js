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

module.exports = { asyncRoute };
