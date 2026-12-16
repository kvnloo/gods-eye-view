import { startStartupGlobe } from './standalone/startupGlobe.js';

const globe = startStartupGlobe(
  document.getElementById('startup-globe-host'),
  document.getElementById('loading-screen'),
);

// Give the bundled raster a short head start. A failed or slow raster never
// prevents the main application from starting.
const bootstrapGrace = new Promise((resolve) => setTimeout(resolve, 200));
Promise.race([globe.ready, bootstrapGrace])
  .then(() => import('./standalone/bootApplication.js'))
  .then(({ applicationReady }) => applicationReady)
  .then((started) => (started ? globe.release() : globe.dismiss()))
  .catch((error) => {
    globe.dismiss();
    console.error("God's Eye View startup failed:", error);
  });
