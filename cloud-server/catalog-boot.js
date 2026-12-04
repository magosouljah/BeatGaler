'use strict';

const { createCatalogRouter } = require('./catalog/routes');
const { actorOf } = require('./identity-authority');

// `catalog` ({ services }) comes from the boot context (cloud-boot); absent => empty router (503).
// The actor is the session that session-security resolved (identity-authority.actorOf); no other source is accepted.
function mountCatalog(app, authenticate, catalog) {
  app.use(createCatalogRouter({ ...catalog?.services, authenticate, getActor: req => actorOf(req), log: console.warn }));
}

module.exports = { mountCatalog };
