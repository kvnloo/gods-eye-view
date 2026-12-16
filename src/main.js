import { startStartupGlobe } from './standalone/startupGlobe.js';
import { prepareDefaultRenderer } from './app/defaultRenderer.js';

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
const waitWarmPaint = () =>
  navigator.serviceWorker?.controller &&
  typeof requestAnimationFrame === 'function'
    ? new Promise((resolve) =>
        requestAnimationFrame(() => setTimeout(resolve, 0)),
      )
    : Promise.resolve();
Promise.race([globe.ready, bootstrapGrace])
  .then(waitWarmPaint)
  .then(() => import('./standalone/bootApplication.js'))
  .then(({ bootApplication }) => bootApplication(prepareViewer))
  .then((started) => {
    discardPreparedViewer?.();
    const settled = started ? globe.release() : globe.dismiss();
    if (started) {
      void import('./app/serviceWorker.js')
        .then(({ registerAppServiceWorker }) => registerAppServiceWorker())
        .catch(() => {});
    }
    return settled;
  })
  .catch(async (error) => {
    await prepareViewer;
    discardPreparedViewer?.();
    globe.dismiss();
    console.error("God's Eye View startup failed:", error);
  });
