import { createStandaloneApplication } from './application.js';
import { startPageLocale } from '../i18n/page.js';
import { loadDefaultRenderer } from '../app/scene.js';
import { describeError } from '../app/errors.js';
import { t } from '../i18n/index.js';
import { PHOTON_SETTING as photonSetting } from '../search/photonSetting.js';

/** Start the localized standalone application with the direct provider’s prepared root. */
export function startStandalone(googleApiKey, googleRoot) {
  // The renderer's chunk streams while the locale starts; a failed load is the
  // scene's to report, when it asks for the renderer.
  loadDefaultRenderer().catch(() => {});

  // The page's language loads before any view renders: its catalog, then the
  // application that renders in it.
  const application = startPageLocale(document).then(() =>
    createStandaloneApplication({
      googleApiKey,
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
    });
}
