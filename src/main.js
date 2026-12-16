import { startStartupGlobe } from './standalone/startupGlobe.js';

const globe = startStartupGlobe(
  document.getElementById('startup-globe-host'),
  document.getElementById('loading-screen'),
);

// The production build preloads the global engine without putting it ahead
// of this module in the parser's script queue. Vite dev serves the ESM engine.
function loadStandaloneEngine() {
  const preload = document.querySelector('link[data-gev-cesium]');
  if (!preload) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = preload.href;
    script.onload = resolve;
    script.onerror = () => reject(new Error('Cesium failed to load'));
    document.head.append(script);
  });
}

const engineReady = loadStandaloneEngine();
engineReady.catch(() => {});

// Give the bundled raster a short head start. A failed or slow raster never
// prevents the main application from starting.
const bootstrapGrace = new Promise((resolve) => setTimeout(resolve, 200));
Promise.race([globe.ready, bootstrapGrace])
  .then(() => import('./standalone/bootApplication.js'))
  .then(({ bootApplication }) => bootApplication(engineReady))
  .then((started) => (started ? globe.release() : globe.dismiss()))
  .catch((error) => {
    globe.dismiss();
    console.error("God's Eye View startup failed:", error);
  });
