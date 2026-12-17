/**
 * @module render/cesium/common
 * @description What the Cesium ports share: the contract's listener rules,
 * its positions as Cesium's, and a camera's heading, pitch and roll read
 * without moving it.
 */
import * as Cesium from 'cesium';

/**
 * One subscription list under the contract's listener rules: subscription
 * order, one removed during delivery does not run, one added during
 * delivery waits for the next event, and a throw goes to `onThrow` while
 * the rest still run. Each subscription is its own entry, so a callback
 * subscribed twice runs twice.
 * @param {(error: unknown) => void} onThrow
 */
export function listenerList(onThrow) {
  // Copied on change, not on delivery: a delivery runs over the list as it
  // stood, and a change made during it makes a new one.
  let entries = [];
  return {
    get size() {
      return entries.length;
    },
    on(cb) {
      const entry = { cb, live: true };
      entries = [...entries, entry];
      return () => {
        if (!entry.live) return;
        entry.live = false;
        entries = entries.filter((e) => e !== entry);
      };
    },
    fire(...args) {
      for (const entry of entries) {
        if (!entry.live) continue;
        try {
          entry.cb(...args);
        } catch (error) {
          onThrow(error);
        }
      }
    },
    clear() {
      for (const entry of entries) entry.live = false;
      entries = [];
    },
  };
}

/** A contract position as ECEF, written into `result` (returned). */
export function toCartesianInto(pos, result) {
  if ('x' in pos)
    return Cesium.Cartesian3.fromElements(pos.x, pos.y, pos.z, result);
  return Cesium.Cartesian3.fromDegrees(
    pos.lon,
    pos.lat,
    pos.height ?? 0,
    undefined,
    result,
  );
}

/** A contract position as ECEF. */
export function toCartesian(pos) {
  if ('x' in pos) return new Cesium.Cartesian3(pos.x, pos.y, pos.z);
  return Cesium.Cartesian3.fromDegrees(pos.lon, pos.lat, pos.height ?? 0);
}

/**
 * Where a listener's throw goes with no `error` listener: the platform's
 * `reportError` (or a rethrow on a microtask), as a browser reports an event
 * listener's exception, loud, while the frame and the other listeners carry
 * on.
 */
export function uncaught(error) {
  if (typeof globalThis.reportError === 'function')
    globalThis.reportError(error);
  else
    queueMicrotask(() => {
      throw error;
    });
}

/**
 * Blob object URLs: one stable URL a blob, revoked only once the blob itself
 * has been collected. Every item that can still draw a blob holds it, so its
 * URL stays valid for as long as anything can load from it (a material that
 * loads on its first draw, a set shown long after it was made); and the
 * same blob always keys the same icon atlas slot.
 * @param {typeof FinalizationRegistry} [Registry] What finds the blobs
 *   collected; `FinalizationRegistry` where there is one.
 */
export function createBlobUrls(Registry = globalThis.FinalizationRegistry) {
  const urls = new WeakMap();
  const collected = Registry
    ? new Registry((url) => URL.revokeObjectURL(url))
    : null;
  return (blob) => {
    let url = urls.get(blob);
    if (!url) {
      url = URL.createObjectURL(blob);
      urls.set(blob, url);
      collected?.register(blob, url);
    }
    return url;
  };
}

/** A blob's object URL: the same one every time it is drawn. */
export const blobUrl = createBlobUrls();

/**
 * How far Cesium's camera may stand from an eye and still be that eye: its
 * world vectors are derived again in floating point (a unit vector's
 * component off by 2e-16 now and then), and a camera that counts any
 * difference as a move would put off `moveEnd` with nothing moving. Metres
 * per metre of distance from the Earth's centre, and the cosine's shortfall
 * from 1 for the unit vectors.
 */
const ROUNDING = 1e-12;

/** Whether Cesium's `world` vectors are the `written` eye, up to rounding. */
export function sameEye(world, written) {
  const p = world.position;
  const q = written.position;
  const scale = Math.max(1, Math.hypot(q.x, q.y, q.z));
  if (Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) > ROUNDING * scale)
    return false;
  for (const key of ['direction', 'up']) {
    const a = world[key];
    const b = written[key];
    if (a.x * b.x + a.y * b.y + a.z * b.z < 1 - ROUNDING) return false;
  }
  return true;
}

/**
 * The pick ray through a canvas point (CSS pixels), as Cesium's
 * `camera.getPickRay` gives it in 3D, without its loss of precision: Cesium
 * adds the near-plane offset to the eye's position (some 6e6 m from the
 * Earth's centre) and takes the position off again, which leaves the
 * direction off by about 1e-9 at a near plane of 0.1 m. Other frustums go
 * to Cesium's own.
 * @param {object} scene
 * @param {object} camera
 * @param {number} x
 * @param {number} y
 * @returns {Cesium.Ray|undefined} Undefined on a canvas with no size.
 */
export function pickRayAt(scene, camera, x, y) {
  const frustum = camera.frustum;
  if (
    scene.mode !== Cesium.SceneMode.SCENE3D ||
    !(frustum instanceof Cesium.PerspectiveFrustum) ||
    frustum.xOffset ||
    frustum.yOffset
  )
    return camera.getPickRay(new Cesium.Cartesian2(x, y));
  const width = scene.canvas.clientWidth;
  const height = scene.canvas.clientHeight;
  // A canvas with no size (hidden, not laid out yet) has no rays, as in
  // Cesium.
  if (!(width > 0 && height > 0)) return undefined;
  const tanPhi = Math.tan(frustum.fovy * 0.5);
  const tanTheta = frustum.aspectRatio * tanPhi;
  const nx = (2 / width) * x - 1;
  const ny = (2 / height) * (height - y) - 1;
  const d = camera.directionWC;
  const r = camera.rightWC;
  const u = camera.upWC;
  const a = nx * tanTheta;
  const b = ny * tanPhi;
  const direction = Cesium.Cartesian3.normalize(
    new Cesium.Cartesian3(
      d.x + r.x * a + u.x * b,
      d.y + r.y * a + u.y * b,
      d.z + r.z * a + u.z * b,
    ),
    new Cesium.Cartesian3(),
  );
  return new Cesium.Ray(Cesium.Cartesian3.clone(camera.positionWC), direction);
}

/**
 * Where the pick ray through a canvas point meets the WGS84 ellipsoid, as
 * Cesium's `camera.pickEllipsoid` finds it in 3D, on `pickRayAt`'s ray.
 * @returns {Cesium.Cartesian3|undefined}
 */
export function pickEllipsoidAt(scene, camera, x, y) {
  if (scene.mode !== Cesium.SceneMode.SCENE3D)
    return camera.pickEllipsoid(new Cesium.Cartesian2(x, y));
  const ray = pickRayAt(scene, camera, x, y);
  if (!ray) return undefined;
  const hit = Cesium.IntersectionTests.rayEllipsoid(
    ray,
    Cesium.Ellipsoid.WGS84,
  );
  if (!hit) return undefined;
  const t = hit.start > 0 ? hit.start : hit.stop;
  return Cesium.Ray.getPoint(ray, t, new Cesium.Cartesian3());
}

/**
 * The east, north and up axes at the eye, as `eastNorthUpAt` last put them:
 * east x, y and z, north x, y and z, then up x, y and z.
 */
const enuAxes = new Float64Array(9);

/**
 * The eye's direction, up and right in the east-north-up frame at the
 * eye, as `measureInEastNorthUp` last put them: direction x, y and z, up
 * x, y and z, then right z.
 */
const enuEye = new Float64Array(7);

/**
 * Puts the east-north-up axes at `p` into `enuAxes`, as Cesium's
 * `Transforms.eastNorthUpToFixedFrame` computes them (the same arithmetic
 * in the same order), without the scratch objects it allocates into.
 */
function eastNorthUpAt(p, ellipsoid) {
  const a = enuAxes;
  const near = Cesium.Math.EPSILON14;
  if (Math.abs(p.x) <= near && Math.abs(p.y) <= near) {
    // At the centre and at the poles Cesium uses fixed axes, turned over
    // south of the equator (which makes -0s of its zeros there).
    const s = Math.abs(p.z) <= near ? 1 : Math.sign(p.z);
    a[0] = 0;
    a[1] = 1;
    a[2] = 0;
    a[3] = -1 * s;
    a[4] = 0 * s;
    a[5] = 0 * s;
    a[6] = 0 * s;
    a[7] = 0 * s;
    a[8] = 1 * s;
    return;
  }
  const r = ellipsoid.oneOverRadiiSquared;
  let ux = p.x * r.x;
  let uy = p.y * r.y;
  let uz = p.z * r.z;
  const um = Math.sqrt(ux * ux + uy * uy + uz * uz);
  ux /= um;
  uy /= um;
  uz /= um;
  let ex = -p.y;
  let ey = p.x;
  let ez = 0.0;
  const em = Math.sqrt(ex * ex + ey * ey + ez * ez);
  ex /= em;
  ey /= em;
  ez /= em;
  a[0] = ex;
  a[1] = ey;
  a[2] = ez;
  a[3] = uy * ez - uz * ey;
  a[4] = uz * ex - ux * ez;
  a[5] = ux * ey - uy * ex;
  a[6] = ux;
  a[7] = uy;
  a[8] = uz;
}

/**
 * Puts a camera's direction, up and right into the east-north-up frame at
 * its eye (`enuEye`), as Cesium's heading, pitch and roll getters do. They
 * set that frame as the camera's transform, which takes each vector through
 * the frame's inverse, crosses direction and up for right and normalizes
 * all three; measure; and set the old transform back. This does the same
 * arithmetic in the same order without moving the camera, so it measures
 * the same to the bit. Cesium's round trip leaves direction, up and right
 * a rounding off where they were, and its camera-update check (to 1e-15)
 * takes that for a move. Only for 3D, where the transform is used as set.
 */
function measureInEastNorthUp(camera, ellipsoid) {
  eastNorthUpAt(camera.positionWC, ellipsoid);
  const a = enuAxes;
  const d = camera.directionWC;
  const u = camera.upWC;
  const dx = a[0] * d.x + a[1] * d.y + a[2] * d.z;
  const dy = a[3] * d.x + a[4] * d.y + a[5] * d.z;
  const dz = a[6] * d.x + a[7] * d.y + a[8] * d.z;
  const ux = a[0] * u.x + a[1] * u.y + a[2] * u.z;
  const uy = a[3] * u.x + a[4] * u.y + a[5] * u.z;
  const uz = a[6] * u.x + a[7] * u.y + a[8] * u.z;
  const rx = dy * uz - dz * uy;
  const ry = dz * ux - dx * uz;
  const rz = dx * uy - dy * ux;
  const dm = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const um = Math.sqrt(ux * ux + uy * uy + uz * uz);
  enuEye[0] = dx / dm;
  enuEye[1] = dy / dm;
  enuEye[2] = dz / dm;
  enuEye[3] = ux / um;
  enuEye[4] = uy / um;
  enuEye[5] = uz / um;
  enuEye[6] = rz / Math.sqrt(rx * rx + ry * ry + rz * rz);
}

/** Whether the direction in `enuEye` is off the vertical, as Cesium judges it. */
function enuLevel() {
  return !Cesium.Math.equalsEpsilon(
    Math.abs(enuEye[2]),
    1.0,
    Cesium.Math.EPSILON3,
  );
}

/**
 * The angle `enuHeading`, `enuPitch` or `enuRoll` last measured, kept here
 * rather than returned so that measuring allocates nothing.
 */
const enuAngle = new Float64Array(1);

/** Cesium's heading of the frame in `enuEye`, into `enuAngle`. */
function enuHeading() {
  const M = Cesium.Math;
  const e = enuEye;
  const turn = enuLevel() ? Math.atan2(e[1], e[0]) : Math.atan2(e[4], e[3]);
  enuAngle[0] = M.TWO_PI - M.zeroToTwoPi(turn - M.PI_OVER_TWO);
}

/** Cesium's pitch of the frame in `enuEye`, into `enuAngle`. */
function enuPitch() {
  enuAngle[0] = Cesium.Math.PI_OVER_TWO - Cesium.Math.acosClamped(enuEye[2]);
}

/** Cesium's roll of the frame in `enuEye`, into `enuAngle`. */
function enuRoll() {
  const M = Cesium.Math;
  enuAngle[0] = enuLevel()
    ? M.zeroToTwoPi(Math.atan2(-enuEye[6], enuEye[5]) + M.TWO_PI)
    : 0.0;
}

const ANGLES = { heading: enuHeading, pitch: enuPitch, roll: enuRoll };

/**
 * Gives `camera` its own `heading`, `pitch` and `roll`, which in 3D measure
 * as Cesium's do without moving the camera, and in other scene modes (and
 * while morphing) ask Cesium's. Returns what takes them off again, or
 * nothing when the camera already has its own (another port's) or Cesium's
 * cannot be found.
 */
export function measureAnglesInPlace(scene, camera) {
  if (Object.hasOwn(camera, 'heading') || !Object.isExtensible(camera))
    return undefined;
  const own = {};
  for (const name of Object.keys(ANGLES)) {
    let proto = Object.getPrototypeOf(camera);
    let get;
    while (proto && !get) {
      get = Object.getOwnPropertyDescriptor(proto, name)?.get;
      proto = Object.getPrototypeOf(proto);
    }
    if (!get) return undefined;
    const measure = ANGLES[name];
    own[name] = {
      configurable: true,
      get() {
        if (scene.mode !== Cesium.SceneMode.SCENE3D) return get.call(this);
        measureInEastNorthUp(
          this,
          scene.mapProjection?.ellipsoid ?? Cesium.Ellipsoid.default,
        );
        measure();
        return enuAngle[0];
      },
    };
  }
  Object.defineProperties(camera, own);
  return () => {
    for (const name of Object.keys(own))
      if (Object.getOwnPropertyDescriptor(camera, name)?.get === own[name].get)
        delete camera[name];
  };
}

/**
 * A camera's heading, pitch and roll as Cesium measures them, the frame
 * measured once for all three in 3D (and the camera left as it was); in
 * other modes, Cesium's.
 */
export function cameraAngles(scene, camera) {
  if (scene.mode !== Cesium.SceneMode.SCENE3D)
    return { heading: camera.heading, pitch: camera.pitch, roll: camera.roll };
  measureInEastNorthUp(
    camera,
    scene.mapProjection?.ellipsoid ?? Cesium.Ellipsoid.default,
  );
  enuHeading();
  const heading = enuAngle[0];
  enuPitch();
  const pitch = enuAngle[0];
  enuRoll();
  return { heading, pitch, roll: enuAngle[0] };
}
