import * as C from 'cesium';
import { gstime, twoline2satrec } from 'satellite.js';
import { createCesiumDraw } from '../../src/render/cesium/draw.js';
import { createRendering } from '../../src/layers/traffic/rendering.js';
import {
  sampleOrbit,
  reckonEarthFixed,
} from '../../src/layers/satellites/motion.js';
import { createRenderPace } from '../../src/renderPace.js';

const list = (size, fn) => Array.from({ length: size }, (_, i) => fn(i));
const epoch = Date.UTC(2026, 0, 1);
const xyz = (lon, lat, height = 0) => ({
  ...C.Cartesian3.fromDegrees(lon, lat, height),
});
const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));
const glyph = (path) =>
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path fill="white" d="' +
      path +
      '"/></svg>',
  );
const images = {
  flights: glyph(
    'M12 0L15 9L24 13V16L14 13V19L18 22V24L12 22L6 24V22L10 19V13L0 16V13L9 9Z',
  ),
  ships: glyph('M12 0L19 8V23H5V8Z'),
  traffic: glyph('M6 1H18V23H6Z'),
  cameras: glyph('M0 5H16V10L24 5V19L16 14V19H0Z'),
};

// Count actual Cesium rows, separately recording anchors in the viewport.
// Inspect outside the timed region so projection, readback and picks cannot
// dominate the very stalls under test.
function inspect(scene, part) {
  const counts = {},
    visible = {};
  const eye = scene.camera.positionWC;
  const horizon = new C.EllipsoidalOccluder(C.Ellipsoid.WGS84, eye);
  const screen = new C.Cartesian2();
  for (const [id, r] of part.sets) {
    if (!r.host?.show || r.host.isDestroyed())
      throw Error('missing host ' + id);
    let n = 0,
      v = 0;
    function visit(p, shown) {
      if (!shown) return;
      n++;
      if (!horizon.isPointVisible(p)) return;
      const s = C.SceneTransforms.worldToWindowCoordinates(scene, p, screen);
      if (s && s.x >= 0 && s.x < 1920 && s.y >= 0 && s.y < 1080) v++;
    }
    if (r.gpu) {
      if (r.gpu.imageState() !== 'settled') throw Error('atlas ' + id);
      const set = r.gpu.set;
      for (let i = 0; i < set.count; i++)
        visit(set.position(i, r.host._tau, new C.Cartesian3()), set.shown(i));
    } else if (r.kind === 'lines') {
      if (part.building()) throw Error('ground still building');
      for (const [key, line] of r.lineParts) {
        const item = r.items.get(key);
        visit(
          item.positions[0],
          item.show !== false && line.ground?.show !== false,
        );
      }
    } else {
      for (let i = 0; i < r.host.length; i++) {
        const p = r.host.get(i);
        visit(p.position, p.show);
      }
    }
    counts[id] = n;
    visible[id] = v;
    if (n !== r.items.size || !v)
      throw Error(JSON.stringify({ id, n, v, expected: r.items.size }));
  }
  return { counts, visible };
}

window.runScene = async function (smoke, waypoints = 4) {
  const widget = new C.CesiumWidget(document.body, {
    baseLayer: false,
    skyBox: false,
    skyAtmosphere: false,
    useDefaultRenderLoop: false,
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity,
    scene3DOnly: true,
    msaaSamples: 1,
    shouldAnimate: false,
    terrainProvider: new C.EllipsoidTerrainProvider(),
  });
  const scene = widget.scene;
  scene.rethrowRenderErrors = true;
  widget.resize();
  if (scene.drawingBufferWidth !== 1920 || scene.drawingBufferHeight !== 1080)
    throw Error('wrong canvas');
  scene.globe.baseColor = C.Color.DARKSLATEGRAY;
  scene.globe.showGroundAtmosphere = false;
  scene.fog.enabled = false;
  if (scene.sun) scene.sun.show = false;
  if (scene.moon) scene.moon.show = false;
  let now = epoch,
    draws = 0;
  const part = createCesiumDraw({
    scene,
    date: () => now,
    report: (e) => {
      throw e;
    },
  });
  const draw = part.port;
  scene.preRender.addEventListener(() => part.beforeRender());
  scene.postRender.addEventListener(() => {
    draws++;
    part.afterRender();
  });
  let seed = 20261216;
  const rand = () =>
    (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  const place = (h) => xyz(45 * rand() - 22.5, 26 * rand() - 13, h);
  const fleets = [];
  for (const [id, n, h, speed, size, color] of [
    ['flights', 3000, 11000, 240, 12, [1, 0.8, 0.1, 1]],
    ['ships', 800, 12, 9, 9, [0.1, 0.9, 1, 1]],
    ['traffic', 1000, 4, 16, 5, [0.4, 1, 0.3, 1]],
  ]) {
    const set = draw.icons({
      id,
      motionClock: { kind: 'live', frames: 'owner' },
      horizonCull: true,
    });
    const items = list(n, (i) => {
      const pos = place(h),
        course = rand() * 360;
      const motion =
        id === 'flights'
          ? {
              kind: 'arc',
              fix: pos,
              t0: now,
              minDtS: 0,
              maxDtS: 30,
              speedMps: speed,
              trackDeg: course,
              turnRateDps: 0,
            }
          : {
              kind: 'lerp',
              from: pos,
              to: { ...pos, y: pos.y + speed * 5 },
              t0: now,
              t1: now + 5000,
            };
      return {
        id: String(i),
        pos,
        image: images[id],
        size: [size, size],
        color,
        rotationMode: 'course',
        motion,
        course,
        meta: { id: i },
      };
    });
    set.set(items);
    fleets.push({ id, items, set });
  }
  const satellites = draw.points({ id: 'satellites' });
  const sats = list(1500, (i) => {
    const angle = (n) => n.toFixed(4).padStart(8);
    const sat = twoline2satrec(
      '1 25544U 98067A   26001.00000000  .00016717  00000+0  30190-3 0  9990',
      '2 25544  51.6400 ' +
        angle((i % 30) * 12) +
        ' 0005000  80.0000 ' +
        angle(Math.floor(i / 30) * 7.2) +
        ' 15.50000000400000',
    );
    return { sat, sample: sampleOrbit(sat, now) };
  });
  const points = sats.map((_, i) => ({
    id: String(i),
    pos: xyz(0, 0),
    color: [1, 1, 1, 1],
    pixelSize: 4,
    meta: { noradId: i },
  }));
  function propagate(frame) {
    const sidereal = gstime(new Date(now));
    for (let i = frame % 30; i < sats.length; i += 30)
      sampleOrbit(sats[i].sat, now, sats[i].sample);
    for (let i = 0; i < sats.length; i++)
      reckonEarthFixed(sats[i].sample, now, sidereal, points[i].pos);
    satellites.upsert(points, { requestRender: false });
  }
  propagate(0);
  const pins = draw.points({ id: 'events' });
  pins.set(
    list(250, (i) => ({
      id: String(i),
      pos: i ? place(100) : xyz(0, 0, 100000),
      pixelSize: i ? 7 : 24,
      color: [1, 0.2, 0.1, 1],
      meta: { key: i },
    })),
  );
  draw.icons({ id: 'cameras' }).set(
    list(250, (i) => ({
      id: String(i),
      pos: place(100),
      size: [12, 12],
      image: images.cameras,
    })),
  );
  const lines = (id) => draw.lines({ id, clampTo: 'tiles', pickable: false });
  const state = {
    _viewer: widget,
    _liveMode: true,
    _showLines: true,
    _qualityTier: 'high',
    _heatSet: lines('flow'),
    _heatOverSet: lines('jam'),
    _heatLineCount: 0,
  };
  const traffic = createRendering({
    state,
    parts: { animation: {}, style: { heatlineOn: () => true } },
  });
  const roads = list(600, (i) => {
    const lon = rand() * 40 - 20,
      lat = rand() * 22 - 11;
    return {
      flow: { level: [0.2, 0.6, 0.9][i % 3] },
      segmentDist:
        waypoints === 4
          ? [10000, 11000, 12000]
          : Array(waypoints - 1).fill(450),
      waypoints: list(waypoints, (j) =>
        waypoints === 4
          ? xyz(lon + 0.1 * j, lat + 0.04 * (j % 2))
          : xyz(
              lon + (0.3 * j) / (waypoints - 1),
              lat + 0.02 * Math.sin((j * Math.PI) / 20),
            ),
      ),
    };
  });
  traffic.rebuildHeatLines(roads);
  function tick(i) {
    now = epoch + Math.round((i * 1000) / 60);
    if (i % 12 === 0) {
      for (const road of roads) road.flow.level += i % 24 === 0 ? 0.01 : -0.01;
      traffic.rebuildHeatLines(roads);
    }
    if (i % 60 === 0)
      for (const { set, items } of fleets) {
        for (const item of items) {
          const m = item.motion;
          const at = part.sets.get(set.id).gpu.drawnAt(item.id);
          item.pos = at;
          if (m.kind === 'arc') m.fix = at;
          else {
            m.from = at;
            m.to = { ...at, y: at.y + (set.id === 'ships' ? 45 : 80) };
            m.t1 = now + 5000;
          }
          m.t0 = now;
        }
        set.upsert(items);
      }
    propagate(i);
    scene.camera.setView({
      destination: C.Cartesian3.fromDegrees(
        6 * Math.sin((i * Math.PI) / 60),
        0,
        6000000,
      ),
    });
    scene.requestRender();
    widget.render();
  }
  function settleFrame() {
    scene.requestRender();
    widget.render();
  }
  async function settle() {
    for (let i = 0; i < (waypoints === 80 ? 1800 : 300); i++) {
      await raf();
      settleFrame();
      if (i > 12 && !part.building() && scene.globe.tilesLoaded) return;
    }
    throw Error('settle timeout');
  }
  tick(0);
  await settle();
  const start = inspect(scene, part);
  const picked = scene.pick(new C.Cartesian2(960, 540))?.id;
  if (picked?.set !== 'events' || picked.meta?.key !== 0)
    throw Error('event pick ' + JSON.stringify(picked));
  const tasks = [];
  const observer = new PerformanceObserver((list) =>
    tasks.push(...list.getEntries()),
  );
  observer.observe({ type: 'longtask' });
  const frames = [];
  await raf();
  const begin = performance.now();
  let prev = begin;
  for (let i = 1; i <= (smoke ? 12 : 120); i++) {
    tick(i);
    await raf();
    const t = performance.now();
    frames.push(t - prev);
    prev = t;
  }
  const end = prev;
  await settle();
  observer.disconnect();
  const finish = inspect(scene, part);
  const used = performance.memory.usedJSHeapSize / 1048576;
  const pace = createRenderPace({
    owner: 'satellites',
    render: { governorRequestRender: () => scene.requestRender() },
  });
  pace.start();
  for (let i = 0; i < 20; i++) pace.set(3);
  const idle = async (ms) => {
    const t = performance.now(),
      initial = draws;
    do {
      await raf();
      if (performance.now() - t >= ms) break;
      if (pace.take()) {
        now += 333;
        propagate(0);
      }
      widget.render();
    } while (performance.now() - t < ms);
    return ((draws - initial) * 1000) / ms;
  };
  await idle(500);
  // Start between shared 3 Hz ticks, away from the boundary of the sample.
  await idle(500 - (performance.now() % (1000 / 3)));
  const idle_gpu_fps = await idle(2000);
  pace.stop();
  frames.sort((a, b) => a - b);
  const q = (p) => frames[Math.ceil(p * frames.length) - 1];
  return {
    orbit_p50_ms: q(0.5),
    orbit_p95_ms: q(0.95),
    orbit_p99_ms: q(0.99),
    long_task_total_ms: tasks
      .filter((t) => t.startTime >= begin && t.startTime < end)
      .reduce((s, t) => s + t.duration, 0),
    js_heap_used_mb: used,
    idle_gpu_fps,
    rendered_entity_count: Object.values(finish.counts).reduce(
      (a, b) => a + b,
      0,
    ),
    start,
    finish,
  };
};
