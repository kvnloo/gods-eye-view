/**
 * A Cesium camera under a port reads its heading, pitch and roll without
 * moving: Cesium's own getters set the east-north-up frame as the camera's
 * transform and set the old one back, three times for the three, which
 * leaves direction, up and right a rounding off; Cesium's camera-update
 * check (to 1e-15) then counts a move. The port's own getters measure the
 * same, to the bit, and leave the camera as it was.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Session } from 'node:inspector/promises';
import * as Cesium from 'cesium';
import { headlessCamera } from './cameraGoldens.js';
import { createCesiumCamera } from './camera.js';
import { createControlledCamera } from './controlledCamera.js';
import { measureAnglesInPlace } from './common.js';
import { predictableTests } from '../../testSupport/predictableV8.mjs';

const ANGLES = ['heading', 'pitch', 'roll'];

/** Cesium's own getter for `name`, read on `camera`. */
const cesiums = (camera, name) =>
  Object.getOwnPropertyDescriptor(Cesium.Camera.prototype, name).get.call(
    camera,
  );

/** The camera's vectors and transform, each component. */
const bits = (camera) => [
  ...[
    camera.position,
    camera.direction,
    camera.up,
    camera.right,
    camera.positionWC,
    camera.directionWC,
    camera.upWC,
    camera.rightWC,
  ].flatMap((v) => [v.x, v.y, v.z]),
  ...Cesium.Matrix4.toArray(camera.transform),
];

const sameBits = (a, b) => a.every((v, i) => Object.is(v, b[i]));

/** A headless Cesium camera with the port's getters. */
function portCamera() {
  const { scene, camera } = headlessCamera();
  scene.postUpdate = new Cesium.Event();
  scene.requestRender = () => {};
  const part = createCesiumCamera({
    scene,
    camera,
    report: (error) => {
      throw error;
    },
  });
  return { scene, camera, part };
}

/**
 * Deterministic views: the equator, mid-latitudes and the poles, looking
 * straight down, straight up, level and between, rolled or not; every third
 * in a `lookAt` frame of its own, as a tracked entity's.
 */
function* views() {
  const lats = [-90, -89.99999, -60, -23.5, 0, 0.5, 37.8, 71, 89.99999, 90];
  const pitches = [
    -Math.PI / 2,
    -Math.PI / 2 + 1e-9,
    -1.2,
    -0.35,
    0,
    0.6,
    Math.PI / 2 - 1e-9,
    Math.PI / 2,
  ];
  const turns = [
    { heading: 0, roll: 0 },
    { heading: 2.3, roll: 0.25 },
    { heading: 5.1, roll: -1.9 },
  ];
  let i = 0;
  for (const lat of lats)
    for (const pitch of pitches)
      for (const { heading, roll } of turns) {
        const lon = -179 + ((i * 47.3) % 358);
        yield {
          name: `#${i} lat ${lat} pitch ${pitch.toFixed(3)} heading ${heading} roll ${roll}`,
          lon,
          lat,
          height: 30 * 7 ** (i % 6),
          orientation: { heading, pitch, roll },
          lookAt: i % 3 === 2,
        };
        i++;
      }
}

/** Puts `camera` at `view`, the same bits each time. */
function place(camera, view) {
  camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
  camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(view.lon, view.lat, view.height),
    orientation: view.orientation,
  });
  if (view.lookAt)
    camera.lookAtTransform(
      Cesium.Transforms.eastNorthUpToFixedFrame(
        Cesium.Cartesian3.fromDegrees(view.lon + 0.01, view.lat * 0.999, 0),
      ),
    );
}

test('in 3D each angle is Cesium’s own, to the bit, at every view', () => {
  const { camera } = portCamera();
  let count = 0;
  for (const view of views()) {
    for (const name of ANGLES) {
      place(camera, view);
      const before = bits(camera);
      const ours = camera[name];
      assert.ok(
        sameBits(bits(camera), before),
        `${view.name}: ${name} moved it`,
      );
      // Cesium's, from the same bits.
      place(camera, view);
      assert.ok(
        Object.is(ours, cesiums(camera, name)),
        `${view.name}: ${name}`,
      );
    }
    count++;
  }
  assert.ok(count >= 200, `${count} views`);
});

test('an eye at the earth’s centre measures as Cesium’s does', () => {
  const { camera } = portCamera();
  const at = () => {
    camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    camera.position = Cesium.Cartesian3.clone(Cesium.Cartesian3.ZERO);
    camera.direction = new Cesium.Cartesian3(0.6, 0, -0.8);
    camera.up = new Cesium.Cartesian3(0.8, 0, 0.6);
    camera.right = Cesium.Cartesian3.cross(
      camera.direction,
      camera.up,
      new Cesium.Cartesian3(),
    );
  };
  for (const name of ANGLES) {
    at();
    const ours = camera[name];
    at();
    assert.ok(Object.is(ours, cesiums(camera, name)), name);
  }
});

test('a thousand reads leave the camera as it was; Cesium’s own move it', () => {
  const { camera } = portCamera();
  let moved = 0;
  let views3d = 0;
  for (const view of views()) {
    views3d++;
    place(camera, view);
    const before = bits(camera);
    for (let i = 0; i < 1000; i++)
      for (const name of ANGLES) assert.equal(typeof camera[name], 'number');
    assert.ok(sameBits(bits(camera), before), view.name);
    for (let i = 0; i < 1000; i++)
      for (const name of ANGLES) cesiums(camera, name);
    if (!sameBits(bits(camera), before)) moved++;
  }
  // Cesium's own reads moved the camera at most views; the port's at none.
  assert.ok(moved > views3d / 2, `Cesium's reads moved ${moved} of ${views3d}`);
});

test('in 2D and Columbus view, and while morphing, Cesium is asked', () => {
  const { scene, camera } = portCamera();
  const view = { lon: 2.35, lat: 48.86, height: 800 };
  view.orientation = { heading: 2.5, pitch: -0.2, roll: 0 };
  for (const mode of [
    Cesium.SceneMode.COLUMBUS_VIEW,
    Cesium.SceneMode.SCENE2D,
    Cesium.SceneMode.MORPHING,
  ])
    for (const name of ANGLES) {
      // Cesium's answer, and where its round trip leaves the camera, the
      // same from the port's getter as from Cesium's.
      scene.mode = Cesium.SceneMode.SCENE3D;
      camera.update(Cesium.SceneMode.SCENE3D);
      place(camera, view);
      scene.mode = mode;
      if (mode === Cesium.SceneMode.MORPHING) camera.update(mode);
      const ours = camera[name];
      const after = bits(camera);
      scene.mode = Cesium.SceneMode.SCENE3D;
      camera.update(Cesium.SceneMode.SCENE3D);
      place(camera, view);
      scene.mode = mode;
      if (mode === Cesium.SceneMode.MORPHING) camera.update(mode);
      assert.ok(Object.is(ours, cesiums(camera, name)), `${mode} ${name}`);
      assert.ok(sameBits(bits(camera), after), `${mode} ${name} moved alike`);
      if (mode === Cesium.SceneMode.MORPHING) assert.equal(ours, undefined);
    }
});

test('the getters are the port’s while it lives, and Cesium’s again after', () => {
  const { scene, camera, part } = portCamera();
  assert.ok(Object.hasOwn(camera, 'heading'));
  // A second port over the same camera keeps the first one's.
  const { get } = Object.getOwnPropertyDescriptor(camera, 'heading');
  const second = createCesiumCamera({
    scene,
    camera,
    report: () => {},
  });
  second.dispose();
  assert.equal(Object.getOwnPropertyDescriptor(camera, 'heading').get, get);
  part.dispose();
  for (const name of ANGLES) assert.ok(!Object.hasOwn(camera, name), name);
});

test('the controlled port’s pose stays kept while its camera is only measured', () => {
  const { scene, camera } = headlessCamera();
  scene.canvas = { clientWidth: 800, clientHeight: 400 };
  scene.isDestroyed = () => false;
  let native;
  const part = createControlledCamera({
    scene,
    controller: (options) => {
      native = options.native;
      return {
        port: { controls: { suspend: () => () => {} } },
        frame: { beforeUpdate() {}, afterUpdate() {} },
        destroy() {},
      };
    },
    query: {},
    requestRender: () => {},
    report: (error) => {
      throw error;
    },
    keyTarget: null,
  });
  camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(2.35, 48.86, 800),
    orientation: { heading: 2.5, pitch: -0.2, roll: 0 },
  });
  const pose = native.pose();
  for (let i = 0; i < 1000; i++) {
    for (const name of ANGLES) camera[name];
    assert.equal(native.pose(), pose, `read ${i}`);
  }
  part.dispose();
  assert.ok(!Object.hasOwn(camera, 'heading'));
});

test('a camera with no getters of Cesium’s, or its own already, is left alone', () => {
  const plain = { heading: 1 };
  assert.equal(measureAnglesInPlace({}, plain), undefined);
  assert.equal(measureAnglesInPlace({}, {}), undefined);
  assert.equal(
    measureAnglesInPlace({}, Object.freeze(Object.create(null))),
    undefined,
  );
});

const allocationTest = predictableTests(import.meta.url);

allocationTest(
  'reading heading, pitch and roll allocates nothing',
  async () => {
    const { camera } = portCamera();
    camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(-97.74, 30.27, 1500),
      orientation: { heading: 0.7, pitch: -0.45, roll: 0.02 },
    });
    const sum = new Float64Array(1);
    const frame = () => {
      for (let i = 0; i < 100; i++)
        sum[0] += camera.heading + camera.pitch + camera.roll;
    };
    for (let f = 0; f < 600; f++) frame();
    const session = new Session();
    session.connect();
    await session.post('HeapProfiler.enable');
    await session.post('HeapProfiler.startSampling', {
      samplingInterval: 16,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    for (let f = 0; f < 200; f++) frame();
    const { profile } = await session.post('HeapProfiler.stopSampling');
    session.disconnect();
    const found = [];
    const under = (node) => {
      if (node.selfSize > 0)
        found.push(
          `${node.callFrame.functionName || '(anonymous)'}:${node.callFrame.lineNumber + 1} ${node.selfSize} B`,
        );
      for (const child of node.children ?? []) under(child);
    };
    const visit = (node) => {
      if (node.callFrame.functionName === 'frame') under(node);
      else for (const child of node.children ?? []) visit(child);
    };
    visit(profile.head);
    assert.deepEqual(found, []);
    assert.ok(Number.isFinite(sum[0]));
  },
);
