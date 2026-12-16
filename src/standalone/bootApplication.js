import { createStandaloneApplication } from './application.js';
import { startPageLocale } from '../i18n/page.js';
import { startDeferredStyles } from './deferredStyles.js';
import { loadDefaultRenderer } from '../app/defaultRenderer.js';
import { describeError } from '../app/errors.js';
import { t } from '../i18n/index.js';
import { PHOTON_SETTING as photonSetting } from '../search/photonSetting.js';

export function bootApplication(prepareViewer, googleRoot = null) {
  // Critical CSS already painted the cover; the panel styles and the async
  // sheets (Cesium widgets, fonts) load beside the app from here.
  startDeferredStyles(document);

  // The renderer's chunk streams while the locale starts; a failed load is the
  // scene's to report, when it asks for the renderer.
  const renderer = Promise.all([loadDefaultRenderer(), prepareViewer]).then(
    ([plugin]) => plugin,
  );
  renderer.catch(() => {});

  // The page's language loads before any view renders: its catalog, then the
  // application that renders in it.
  const application = startPageLocale(document).then(() =>
    createStandaloneApplication({
      renderer,
      googleApiKey: import.meta.env.GOOGLE_MAPS_API_KEY,
      googleRoot,
      cesiumToken: import.meta.env.CESIUM_ION_TOKEN,
      geospatial:
        photonSetting === undefined
          ? {}
          : { endpoints: { photon: photonSetting } },
      allowQaRegistration: import.meta.env.DEV,
    }),
  );

  return application
    .then((app) => app.start())
    .catch((error) => {
      console.error("God's Eye View initialization failed:", error);
      const loaderStatus = document.querySelector(
        '#loading-screen .loader-status',
      );
      loaderStatus.textContent = t('Error: {message}', {
        message: describeError(error),
      });
      loaderStatus.style.color = '#ff4444';
      return null;
    });
}
