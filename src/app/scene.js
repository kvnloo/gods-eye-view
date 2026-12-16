import { createApplicationOperations } from './operations.js';
import { registerDataCredits } from '../data/dataCredits.js';
import { selectionZoomAnchor } from '../data/selectionZoomAnchor.js';
import { mountCreditsView } from '../ui/creditsView.js';
import { trackCreditLineHeight } from '../ui/creditLineHeight.js';
import { MapStackController } from '../mapStackController.js';
import { mapEngineFor } from '../maps/engine.js';
import { initLogoGaze } from '../logoGaze.js';
import { inputFor } from '../input/dispatcher.js';
import {
  holdContinuousRender,
  installRenderGovernor,
  uninstallRenderGovernor,
  governorRequestRender,
  releaseContinuousRender,
} from '../renderGovernor.js';
import { describeError } from './errors.js';
import { isEmbeddedInline } from './embed.js';
import { worldClock, worldTimeFor } from '../time/worldClock.js';
import { followWorldTime } from '../time/viewerClock.js';
import { t } from '../i18n/index.js';
import {
  applicationHooksOf,
  provideApplicationHooks,
} from '../render/applicationHooks.js';
import { keepPanelRendering } from './panelRendering.js';
import { useStatusStore } from '../ui/stores/status.js';
import { applicationPinia } from '../ui/vueRuntime.js';
import { createSceneHost } from '../render/rendererOf.js';
import {
  divisionPolygons,
  placePolygons,
  populatedPlaces,
} from '../data/placeBelow.js';
import {
  isSeamEdge,
  labelPoint,
  ringAreaKm2,
  ringPolylines,
} from '../ui/cockpitOrbitalGeo.js';
import { registerWorldOverlayPaintLane } from '../overlays/worldOverlay.js';
import { loadDefaultRenderer } from './defaultRenderer.js';
import { activateFieldLite, detectFieldLite } from './fieldLite.js';

export { loadDefaultRenderer };

/**
 * Construct the application globe using the caller's local configuration.
 * `renderer` is the `RendererPlugin` that draws it, or a promise of one
 * (default: Cesium, `loadDefaultRenderer`). The
 * application runs on a renderer with only the contract's required members:
 * what a renderer's plugin hands it beside the contract
 * (`src/render/applicationHooks.js`) it uses where given, and does without
 * where not.
 */
export async function createApplicationScene({
  renderer: givenPlugin,
  requestServices,
  googleApiKey,
  googleTokens = null,
  cesiumToken,
  credits,
  MapController = MapStackController,
  mapOptions = {},
  loaderStatus,
  signal,
  defer,
}) {
  const operations = createApplicationOperations({
    requests: requestServices,
    signal,
  });
  defer(initLogoGaze());
  const previousKey = window.__GOOGLE_MAPS_API_KEY__;
  if (googleApiKey) {
    window.__GOOGLE_MAPS_API_KEY__ = googleApiKey;
    defer(() => {
      if (window.__GOOGLE_MAPS_API_KEY__ !== googleApiKey) return;
      if (previousKey === undefined) delete window.__GOOGLE_MAPS_API_KEY__;
      else window.__GOOGLE_MAPS_API_KEY__ = previousKey;
    });
  }
  loaderStatus.textContent = t('Configuring viewer...');
  const rendererPlugin = (await givenPlugin) ?? (await loadDefaultRenderer());
  signal.throwIfAborted();
  const container = document.getElementById('cesiumContainer');
  const renderer = await rendererPlugin.create({
    container,
    googleApiKey: googleApiKey || undefined,
    googleTokens: googleTokens
      ? (options) => googleTokens.token(options)
      : undefined,
    worldDataToken: cesiumToken || undefined,
    signal,
  });
  // The scene object every layer and tool is handed: the application's own,
  // bound to the renderer.
  const scene = createSceneHost(renderer, { container });
  const viewer = scene.host;
  // The governor keeps its holds on the renderer's frame port. The
  // parked camera and its tile loads request frames as they need them.
  installRenderGovernor(renderer.frame, { camera: renderer.camera });
  governorRequestRender('startup');
  defer(() => {
    try {
      uninstallRenderGovernor(renderer.frame);
    } finally {
      try {
        renderer.destroy();
      } finally {
        scene.release();
      }
    }
  });
  // What the plugin hands the application beside the contract, each hook
  // optional (render/applicationHooks.js).
  if (typeof rendererPlugin.applicationHooks === 'function')
    provideApplicationHooks(
      renderer,
      rendererPlugin.applicationHooks(renderer),
    );
  const hooks = applicationHooksOf(renderer);
  // The renderer follows its container's size (`Renderer.resize`).
  if (typeof ResizeObserver === 'function' && container) {
    const resizes = new ResizeObserver(() => renderer.resize());
    resizes.observe(container);
    defer(() => resizes.disconnect());
  }
  // Before any layer binds a click: every layer and tool shares this one.
  // Deferred after the renderer, so it is released before the renderer goes.
  const input = inputFor(viewer);
  defer(() => input.destroy());
  // Ctrl+wheel and trackpad pinches zoom the globe, not the page.
  const { controls } = renderer.camera;
  if (!controls.zoomInputs.includes('ctrlWheel'))
    controls.zoomInputs = [...controls.zoomInputs, 'ctrlWheel'];
  // A wheel zoom with the cursor on the selected plane, satellite or vessel
  // heads for it, not for the ground under it.
  if (renderer.capabilities.has('zoomAnchor')) {
    controls.zoomAnchor = selectionZoomAnchor;
    defer(() => {
      controls.zoomAnchor = null;
    });
  }
  // The user's outward zooms stop at a whole-Earth view, which stays framed.
  if (renderer.capabilities.has('keepEarthFramed')) {
    controls.keepEarthFramed = true;
    defer(() => {
      controls.keepEarthFramed = false;
    });
  }
  // The renderer's own notice when the globe stops drawing, in place of a
  // dead-end panel; an inline panel must not reload or navigate its host's
  // page.
  const offRenderFailure = hooks.renderFailureNotice?.({
    allowReload: !isEmbeddedInline(),
    store: useStatusStore(applicationPinia()),
  });
  if (offRenderFailure) defer(offRenderFailure);
  defer(
    followWorldTime(viewer, worldTimeFor('sky'), {
      subscribe: worldClock.subscribe,
      requestRender: () => governorRequestRender('world-time'),
      // A playing world time moves something every frame: draw at the
      // display's rate meanwhile, not the parked scene's cap.
      onPlaying: (playing) =>
        playing
          ? holdContinuousRender('world-time')
          : releaseContinuousRender('world-time'),
    }),
  );
  registerDataCredits(viewer, credits);
  // The credits, in the application's own line, unless the renderer shows
  // them in a display of its own.
  if (!hooks.ownCreditDisplay) defer(mountCreditsView(viewer));
  // The HUD corners above the line clear it when it wraps.
  defer(trackCreditLineHeight(document));
  loaderStatus.textContent =
    googleApiKey || googleTokens || cesiumToken
      ? t('Loading Google 3D Tiles...')
      : t('Loading the keyless globe...');
  // The map stacks, and the photoreal base among them, switch through the
  // scene's map engine: the renderer's own, or its globe port.
  const engine = mapOptions.engine ?? mapEngineFor(viewer);
  // Keyless first: the globe starts on the keyless stack at once and the
  // photoreal tileset, when a key is set, is swapped in as it arrives. Boot
  // never waits on the Google handshake.
  const photorealLoad = Promise.resolve()
    .then(() =>
      engine.loadPhotoreal?.(viewer, {
        googleApiKey,
        googleTokens,
        cesiumToken,
      }),
    )
    .then(
      (result) => result ?? { tileset: null, route: 'none', errors: [] },
      (error) => ({ tileset: null, route: 'none', errors: [error] }),
    );
  let tileset = null;
  defer(() => {
    if (!tileset || engine.isDestroyed(tileset)) return;
    engine.removeTileset(viewer, tileset);
    engine.release(tileset);
  });
  const fieldLite = detectFieldLite();
  if (fieldLite.active) {
    const fieldLiteHandle = activateFieldLite({
      document,
      window: globalThis.window,
      state: fieldLite,
    });
    defer(() => fieldLiteHandle.deactivate());
  }
  renderer.globe.setGlobeVisible(true);

  loaderStatus.textContent = t('Initializing systems...');

  const mapStackController = new MapController(viewer, {
    requestRender: governorRequestRender,
    ...mapOptions,
    engine,
    googleTileset: null,
    cesiumToken,
    initialStack: 'esri-imagery',
    // Rebroadcast stack changes as 'gev:map-stack-changed' (subscribeMapStack
    // in mapStackEvents.js) so layers react without coupling MapStackController
    // to them. Fires on 'switching'/'ready'/'error'; listeners derive the
    // surface regime from live scene state, so intermediate emissions are
    // harmless.
    onChange: (state) => {
      window.dispatchEvent(
        new CustomEvent('gev:map-stack-changed', { detail: state }),
      );
    },
    onError: (message) => console.warn('[MapStack]', message),
  });
  defer(() => mapStackController.destroy());
  await mapStackController.setStack('esri-imagery', {
    silent: true,
    progressiveTerrain: true,
  });
  // The hot swap. A provider can finish after cancellation, so its result is
  // released unless the scene is still up.
  const photoreal = photorealLoad.then(async (loaded) => {
    const loadedTileset = loaded.tileset;
    if (signal.aborted) {
      if (loadedTileset) engine.release(loadedTileset);
      return loaded;
    }
    if (!loadedTileset) {
      if (loaded.errors.length)
        console.warn(
          '[Init] Google 3D Tiles unavailable, using the keyless globe:',
          loaded.errors.at(-1),
        );
      return loaded;
    }
    tileset = loadedTileset;
    engine.showTileset(tileset, false);
    engine.addTileset(viewer, tileset);
    await mapStackController.attachPhotoreal(loadedTileset);
    console.info(`[Init] Google 3D Tiles loaded via ${loaded.route}.`);
    return loaded;
  });
  photoreal.catch((error) =>
    console.warn('[Init] Photoreal hot swap failed:', error),
  );

  signal.throwIfAborted();
  return {
    renderer,
    viewer,
    get tileset() {
      return tileset;
    },
    photoreal,
    mapStackController,
    operations,
    input,
    // Keeps the globe drawing in an inline panel whose host stops animation
    // frames (embed mode, src/app/embed.js); returns its disposer.
    keepPanelRendering: (options) => keepPanelRendering(renderer, options),
    // What the renderer's plugin hands the application beside the contract,
    // each optional: trims stale draw commands, says whether an entity is
    // the renderer's own, and what QA scripts read
    // (render/applicationHooks.js).
    trimStaleCommands: hooks.trimStaleCommands,
    viewerDrawsEntity: hooks.viewerDrawsEntity,
    qaHandles: hooks.qaHandles,
    // Architectural hooks for geopolitical borders and upright screen-space
    // labels from Core's bundled Natural Earth packs (no extra network fetch).
    geopolitical: Object.freeze({
      placePolygons,
      populatedPlaces,
      divisionPolygons,
      isSeamEdge,
      ringPolylines,
      labelPoint,
      ringAreaKm2,
      registerWorldOverlayPaintLane,
    }),
  };
}
