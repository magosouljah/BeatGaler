'use strict';

const { createCatalogRouter } = require('./catalog/routes');

// `catalog` ({ services }) comes from the boot context (cloud-boot); absent => empty router (503).
function mountCatalog(app, authenticate, catalog) {
  app.use(createCatalogRouter({ ...catalog?.services, authenticate, log: console.warn }));
}

module.exports = { mountCatalog };
