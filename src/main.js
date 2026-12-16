import { startStartupGlobe } from './standalone/startupGlobe.js';
import { prepareDefaultRenderer } from './app/defaultRenderer.js';
import { prefetchGoogleRoot } from './maps/googleRoot.js';

// The directly configured Google root streams beside the application and
// renderer; it is null without a key.
const googleRoot = prefetchGoogleRoot(import.meta.env.GOOGLE_MAPS_API_KEY);

const globe = startStartupGlobe(
  document.getElementById('startup-globe-host'),
  document.getElementById('loading-screen'),
);

// The real renderer can draw into its standalone host while the HUD modules
// load. A failure here leaves the application's normal construction path.
let discardPreparedViewer;
const container = document.querySelector('[data-standalone-globe]');
const prepareViewer =
  container &&
  import.meta.env.BASE_URL !== '/panel/' &&
  !location.hash &&
  new URLSearchParams(location.search).get('intro') !== '1'
    ? prepareDefaultRenderer(container)
        .then((dispose) => {
          discardPreparedViewer = dispose;
        })
        .catch(() => {})
    : Promise.resolve();

// Give the bundled raster a short head start. A failed or slow raster never
// prevents the main application from starting.
const bootstrapGrace = new Promise((resolve) => setTimeout(resolve, 200));
Promise.race([globe.ready, bootstrapGrace])
  .then(() => import('./standalone/bootApplication.js'))
  .then(({ bootApplication }) => bootApplication(prepareViewer, googleRoot))
  .then((started) => {
    discardPreparedViewer?.();
    return started ? globe.release() : globe.dismiss();
  })
  .catch(async (error) => {
    await prepareViewer;
    discardPreparedViewer?.();
    globe.dismiss();
    console.error("God's Eye View startup failed:", error);
  });
