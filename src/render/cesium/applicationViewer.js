import * as Cesium from 'cesium';
import { applyModelAtmosphereWorkaround } from '../../app/atmosphereCompat.js';
import { detectFieldLite } from '../../app/fieldLite.js';
import { frameRateCap } from '../../renderGovernor.js';
import { preloadImageryAhead } from './imageryLookAhead.js';
import { capGeometryWorkers, globeTilesDrawn } from './internals.js';
import { browserMemoryClass, isConstrainedMemoryClass } from './memoryClass.js';
import { StarrySky } from './starrySky.js';

/**
 * At the farthest a hand can zoom out, the globe is this share of the
 * screen's height across. Cesium sets no limit, so zooming on left the globe
 * a speck among the stars.
 */
const MIN_GLOBE_SHARE = 0.3;

/**
 * The farthest a hand can zoom out, in metres above the ellipsoid, for a
 * vertical field of view. It follows the screen's shape, as the app's own
 * whole-globe view does, so that view always lies within it.
 * @param {number} fovy Vertical field of view, radians.
 */
export function zoomOutLimit(fovy) {
  const radius = Cesium.Ellipsoid.WGS84.maximumRadius;
  const angular = Math.atan(MIN_GLOBE_SHARE * Math.tan(fovy / 2));
  return radius / Math.sin(angular) - radius;
}

/**
 * Hold a hand's zoom out to `zoomOutLimit` on the globe, each frame, since the
 * field of view follows the screen's shape. The limit never sits below the
 * camera: one already past it (a flight, a screen turned) stops there rather
 * than jumping in at the next zoom. Flat maps keep Cesium's own, unlimited.
 * @returns {() => void} Stop limiting.
 */
export function limitZoomOut(viewer) {
  const { scene, camera } = viewer;
  return scene.preRender.addEventListener(() => {
    const controller = scene.screenSpaceCameraController;
    const fovy = camera.frustum.fovy;
    if (scene.mode !== Cesium.SceneMode.SCENE3D || !Number.isFinite(fovy)) {
      controller.maximumZoomDistance = Number.POSITIVE_INFINITY;
      return;
    }
    controller.maximumZoomDistance = Math.max(
      zoomOutLimit(fovy),
      camera.positionCartographic?.height ?? 0,
    );
  });
}

/**
 * Make `camera.rotate` skip a turn about a zero (or NaN) axis. With the
 * pointer on the centre of a whole-globe view, Cesium's wheel zoom
 * (`ScreenSpaceCameraController` `handleZoom`) can ask for one: a debug
 * build of Cesium throws from `Scene.initializeFrame`, stopping the render
 * loop, and a production build writes NaN into the camera's pose. The zoom
 * still goes on in the wheel's direction after the skipped turn.
 * @param {Cesium.Camera} camera
 */
export function guardDegenerateRotation(camera) {
  const rotate = camera.rotate;
  camera.rotate = function (axis, angle) {
    if (!(Cesium.Cartesian3.magnitudeSquared(axis) > 0)) return;
    return rotate.call(this, axis, angle);
  };
}

/**
 * Give each frame's uniforms the canvas's viewport before it draws. Cesium
 * works out the frame's geometric tolerance (`czm_geometricToleranceOverMeter`)
 * from the viewport of the last draw, before it sets the frame's own. After a
 * ray pick (`sampleHeight`, `clampToHeight`, `pickFromRay`, drawn into 1×1
 * pixel) that is ~1000 times too large: ground primitives' shadow volumes
 * sink tens of kilometres, past the far plane, and a drawn area's fill
 * vanishes for that frame (CesiumGS/cesium#12017). The reset runs once every
 * preRender listener has, so a pick made in one is covered too.
 * @param {Cesium.Scene} scene
 * @returns {() => void} Stop.
 */
export function resetViewportBeforeRender(scene) {
  const event = scene.preRender;
  const raise = event.raiseEvent;
  const full = new Cesium.BoundingRectangle();
  function raiseThenReset(...args) {
    const result = raise.apply(this, args);
    const { context } = scene;
    if (context?.uniformState) {
      full.width = context.drawingBufferWidth;
      full.height = context.drawingBufferHeight;
      context.uniformState.viewport = full;
    }
    return result;
  }
  event.raiseEvent = raiseThenReset;
  return () => {
    if (event.raiseEvent === raiseThenReset) event.raiseEvent = raise;
  };
}

// The limit is the page's, not a viewer's: Cesium shares its workers.
let geometryWorkersCapped = false;
function capGeometryWorkersOnce(fieldLite = detectFieldLite()) {
  if (geometryWorkersCapped) return;
  const maxWorkers = fieldLite?.active
    ? fieldLite.budget.maxGeometryWorkers
    : isConstrainedMemoryClass(browserMemoryClass())
      ? 2
      : 0;
  if (!maxWorkers) return;
  geometryWorkersCapped = true;
  capGeometryWorkers({ TaskProcessor: Cesium.TaskProcessor }, maxWorkers);
}

// Dev convenience: expose the app's Cesium instance for console/preview probing
// (single shared module instance — avoids dual-Cesium state bugs when testing).
if (import.meta.env?.DEV && typeof window !== 'undefined' && !window.__CESIUM__)
  window.__CESIUM__ = Cesium;

/**
 * CesiumWidget options for the standard globe viewer. `showRenderLoopErrors`
 * false leaves render errors to the caller's own notice instead of Cesium's
 * panel; `msaa` is the multisampling to start with (0 off, 4 by default).
 * The drawing buffer is kept after presenting, for `capture` and
 * `readPixels` to read the frame drawn. It draws at the display's pixel
 * ratio (a 3x phone: 3 drawing-buffer pixels per CSS pixel), not Cesium's
 * default of one per CSS pixel; the quality port steps it down under load.
 */
export function applicationViewerOptions(
  creditContainer,
  { showRenderLoopErrors = true, msaa = 4, fieldLite = detectFieldLite() } = {},
) {
  const liteActive = Boolean(fieldLite?.active && fieldLite.budget);
  const effectiveMsaa = liteActive ? fieldLite.budget.msaaSamples : msaa || 1;
  return {
    baseLayer: false,
    // Replaces the blocky Tycho-2 default. An option, not `skyBox: false`,
    // which would also stop CesiumWidget from creating the Sun and Moon.
    // Field Lite skips the cubemap starfield allocation & shader compile.
    skyBox:
      liteActive && fieldLite.budget.deferHeavyVisualPasses
        ? false
        : new StarrySky(),
    creditContainer,
    creditViewport: creditContainer,
    // Cesium's 1 is no multisampling.
    msaaSamples: effectiveMsaa,
    // The globe is 3D-only; skips 2D/Columbus polyline & geometry duplication.
    scene3DOnly: true,
    // Cesium renders into its own MSAA FBO (`msaaSamples`) and blits to the
    // default canvas backbuffer, so canvas-level antialias is redundant.
    contextOptions: {
      webgl: { preserveDrawingBuffer: true, antialias: false },
    },
    showRenderLoopErrors,
    useBrowserRecommendedResolution: false,
  };
}

/**
 * The globe's terrain and imagery tile streaming for a device memory class:
 * the ancestors of the tiles in view load first, so a coarse globe is drawn
 * at once wherever the camera goes and refines in place; siblings outside the
 * view are not fetched. Cesium keeps up to `tileCacheSize` tiles it has
 * stopped drawing: 200 on desktop, so an orbit back over ground already seen
 * draws from memory, and 64 on a constrained device.
 * @param {{preloadAncestors?: boolean, preloadSiblings?: boolean,
 *   tileCacheSize?: number}} globe
 * @param {{touchOnly?: boolean, deviceMemory?: number}} [device]
 */
export function applyGlobeStreaming(
  globe,
  device = browserMemoryClass(),
  fieldLite = detectFieldLite(),
) {
  if (!globe) return;
  if (fieldLite?.active && fieldLite.budget) {
    globe.preloadAncestors = fieldLite.budget.preloadAncestors;
    globe.preloadSiblings = fieldLite.budget.preloadSiblings;
    globe.tileCacheSize = fieldLite.budget.tileCacheSize;
    globe.maximumScreenSpaceError = fieldLite.budget.maximumScreenSpaceError;
    return;
  }
  globe.preloadAncestors = true;
  globe.preloadSiblings = false;
  globe.tileCacheSize = isConstrainedMemoryClass(device) ? 64 : 200;
}

/**
 * Give the first terrain frame the shader and asset budget. Keep the scene's
 * visibility settings writable while the environment waits for that frame.
 */
function deferEnvironment(scene) {
  const sky = [scene.skyBox, scene.skyAtmosphere, scene.sun, scene.moon]
    .filter(Boolean)
    .map((part) => {
      const update = part.update;
      part.update = () => undefined;
      return () => {
        part.update = update;
      };
    });
  const resume = () => {
    offFrame();
    if (scene.isDestroyed()) return;
    for (const restore of sky) restore();
    scene.requestRender();
  };
  // If the globe is hidden or imagery is slow, still restore the environment.
  const backstop = setTimeout(resume, 750);
  const offFrame = scene.postRender.addEventListener(() => {
    if (!scene.globe.show || !globeTilesDrawn(scene.globe).length) return;
    offFrame();
    clearTimeout(backstop);
    if (typeof globalThis.requestIdleCallback === 'function')
      globalThis.requestIdleCallback(resume, { timeout: 300 });
    else setTimeout(resume, 0);
  });
}

const startupViewers = new WeakMap();

/**
 * Start the actual standalone viewer on its packaged Natural Earth imagery.
 * The app adopts this same WebGL context and switches to its normal map stack.
 */
export function prepareApplicationViewer(container) {
  const viewer = createApplicationViewer({
    container,
    creditContainer: document.createElement('div'),
    showRenderLoopErrors: false,
    msaa: 0,
  });
  try {
    const imagery = viewer.imageryLayers.addImageryProvider(
      new Cesium.UrlTemplateImageryProvider({
        url:
          Cesium.buildModuleUrl('Assets/Textures/NaturalEarthII/') +
          '{z}/{x}/{reverseY}.jpg',
        tilingScheme: new Cesium.GeographicTilingScheme(),
        maximumLevel: 0,
      }),
    );
    viewer.resolutionScale = 1 / Math.max(1, globalThis.devicePixelRatio || 1);
    viewer.scene.globe.show = true;
    viewer.scene.requestRenderMode = true;
    viewer.scene.maximumRenderTimeChange = Infinity;
    viewer.scene.requestRender();
    const prepared = { viewer, imagery };
    startupViewers.set(container, prepared);
    return () => {
      if (startupViewers.get(container) !== prepared) return;
      startupViewers.delete(container);
      viewer.destroy();
    };
  } catch (error) {
    viewer.destroy();
    throw error;
  }
}

/**
 * Create the standard globe viewer in caller-owned, visible containers;
 * `msaa` as `applicationViewerOptions` takes it. On a device short of memory
 * (`isConstrainedMemoryClass`) the first call caps Cesium's primitive geometry
 * at 2 workers for the whole Cesium instance, every viewer on it included,
 * for the rest of the page: destroying the viewer does not lift it.
 */
export function createApplicationViewer({
  container,
  creditContainer,
  showRenderLoopErrors,
  msaa,
}) {
  if (!container || !creditContainer)
    throw new TypeError('Viewer and credit containers are required');
  const fieldLite = detectFieldLite();
  const liteActive = Boolean(fieldLite?.active && fieldLite.budget);
  const startup = startupViewers.get(container);
  if (startup) {
    startupViewers.delete(container);
    const { viewer, imagery } = startup;
    viewer.imageryLayers.remove(imagery);
    viewer.useBrowserRecommendedResolution = false;
    const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
    viewer.resolutionScale = liteActive
      ? Math.min(1, fieldLite.budget.pixelRatioCap / dpr)
      : 1;
    viewer.scene.msaaSamples = liteActive
      ? fieldLite.budget.msaaSamples
      : (msaa ?? 4) || 1;
    return viewer;
  }
  // Before the first primitive: Cesium never stops a geometry worker it
  // has started.
  capGeometryWorkersOnce(fieldLite);
  const viewer = new Cesium.CesiumWidget(
    container,
    applicationViewerOptions(creditContainer, {
      showRenderLoopErrors,
      msaa,
      fieldLite,
    }),
  );
  try {
    // Until the render governor takes over (src/renderGovernor.js, installed
    // by src/app/scene.js), tick at its cap (the Display panel's Frame rate;
    // undefined, the display's rate, when unlimited).
    viewer.targetFrameRate = frameRateCap() || undefined;
    // A phone pinch spans fewer screen pixels than desktop zoom gestures.
    // Keep Cesium's distance-aware zoom and collision limits, with less travel
    // required on touch-first screens. Mouse/trackpad sensitivity stays native.
    if (globalThis.matchMedia?.('(pointer: coarse)').matches)
      viewer.scene.screenSpaceCameraController.zoomFactor *= 3;
    limitZoomOut(viewer);
    // Cesium's wheel zoom can ask for a turn about a zero axis.
    guardDegenerateRotation(viewer.camera);
    // A height probe leaves its 1×1 viewport for the next frame's uniforms.
    resetViewportBeforeRender(viewer.scene);
    // A narrow view carried along an orbit outruns the imagery under it.
    if (!liteActive) preloadImageryAhead(viewer);
    // Before any tile builds a draw command: Cesium's per-vertex model
    // atmosphere fails to LINK on Apple's Metal backend and kills the
    // render loop. See app/atmosphereCompat.js.
    applyModelAtmosphereWorkaround(viewer.scene);
    viewer.scene.globe.show = false;
    applyGlobeStreaming(viewer.scene.globe, browserMemoryClass(), fieldLite);
    if (liteActive) {
      const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
      viewer.resolutionScale = Math.min(
        1,
        fieldLite.budget.pixelRatioCap / dpr,
      );
      if (fieldLite.budget.deferHeavyVisualPasses) {
        if (viewer.scene.fog) viewer.scene.fog.enabled = false;
        if (viewer.scene.skyAtmosphere) viewer.scene.skyAtmosphere.show = false;
        if (viewer.scene.sun) viewer.scene.sun.show = false;
        if (viewer.scene.moon) viewer.scene.moon.show = false;
      }
    } else {
      viewer.scene.skyAtmosphere.show = true;
      viewer.scene.skyAtmosphere.atmosphereLightIntensity = 18;
      viewer.scene.skyAtmosphere.saturationShift = -0.12;
      viewer.scene.skyAtmosphere.brightnessShift = -0.08;
      deferEnvironment(viewer.scene);
    }
    return viewer;
  } catch (error) {
    viewer.destroy();
    throw error;
  }
}
