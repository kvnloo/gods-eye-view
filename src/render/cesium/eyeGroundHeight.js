/**
 * @module render/cesium/eyeGroundHeight
 * @description How often Cesium reads the ground under its camera, while a
 * camera controller of the application's drives it.
 *
 * Cesium reads that height at the start of every frame the camera has moved
 * in (`Scene.initializeFrame`). Over 3D tiles the read copies a tile's
 * vertices back from the GPU and waits for them, on every frame of a follow.
 * Cesium's own collision is off under a controller, which leaves the height
 * one use: whether the camera is underground (the sky and the fog are hidden
 * there). So the last height is kept while the eye is above that ground and
 * has moved less than `REUSE_SHARE` of its height over it, for at most
 * `REUSE_MS`: an eye flown into a cliff or a tower is told it is inside that
 * much later. Near the ground, or under it, the ground is read on every
 * frame the camera moves, as Cesium does. Where a read finds no ground (a
 * camera following an aircraft up close has no tile loaded under itself) that
 * answer is kept for `REUSE_MS` too: the eye is not underground there.
 *
 * Far above the ground (`FAR_CLEARANCE_M`: over any tower, with the camera
 * moved by hand as much as by a controller) the read is kept longer and
 * through a longer move: a hand on the mouse cannot bring the eye down to
 * the roofs inside `FAR_MS`, and every read there is a GPU round trip the
 * page waits for (~40% of an orbit's frames on a throttled CPU).
 */
import * as Cesium from 'cesium';
import {
  answerGroundHeightStale,
  groundHeightUnderCamera,
} from './internals.js';

/** The share of its height above the ground the eye may move on one read. */
const REUSE_SHARE = 0.1;
/** The longest one read is kept, ms: tiles refine and maps are switched. */
const REUSE_MS = 500;
/** Eye height over the last read ground from which the far rules hold, m. */
const FAR_CLEARANCE_M = 1500;
/** The share of its height the far eye may move on one read. */
const FAR_SHARE = 0.5;
/** The longest one read is kept by the far eye, ms. */
const FAR_MS = 2000;

/**
 * Keep the ground height under the camera for as long as the module says.
 * @param {object} scene
 * @param {() => number} [now] Milliseconds, never going back.
 * @returns {() => void} Let Cesium read it on every move again.
 */
export function reuseEyeGroundHeight(scene, now = () => performance.now()) {
  /** Where and when the height was last read; `readAt` NaN before any. */
  const readFrom = new Cesium.Cartesian3();
  let readAt = NaN;

  function usable() {
    const age = now() - readAt;
    if (!(age < FAR_MS)) return false;
    const ground = groundHeightUnderCamera(scene);
    if (ground === undefined) return age < REUSE_MS;
    const { positionCartographic, positionWC } = scene.camera;
    const clearance = positionCartographic.height - ground;
    if (!(clearance > 0)) return false;
    const far = clearance >= FAR_CLEARANCE_M;
    if (!far && !(age < REUSE_MS)) return false;
    return (
      Cesium.Cartesian3.distance(readFrom, positionWC) <=
      clearance * (far ? FAR_SHARE : REUSE_SHARE)
    );
  }

  return answerGroundHeightStale(scene, {
    get: (stale) => stale && !usable(),
    cleared() {
      Cesium.Cartesian3.clone(scene.camera.positionWC, readFrom);
      readAt = now();
    },
  });
}
