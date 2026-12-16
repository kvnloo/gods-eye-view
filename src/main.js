import { prefetchGoogleRoot } from './maps/googleRoot.js';
import { startDeferredStyles } from './standalone/deferredStyles.js';

const googleApiKey = import.meta.env.GOOGLE_MAPS_API_KEY;
const googleRoot = prefetchGoogleRoot(googleApiKey);

// Start the panel styles beside the application and its renderer.
startDeferredStyles(document);

import('./standalone/start.js')
  .then(({ startStandalone }) => startStandalone(googleApiKey, googleRoot))
  .catch((error) => {
    console.error("God's Eye View initialization failed:", error);
  });
