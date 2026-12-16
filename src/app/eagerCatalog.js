import { createCatalogFromModules } from './constructCatalog.js';
import { layerModules } from './layerModules.js';

/** The catalog with every layer constructor already loaded; the app's entry loads them on demand (loadApplicationCatalog). */
export function createApplicationCatalog(options) {
  return createCatalogFromModules(layerModules, options);
}
