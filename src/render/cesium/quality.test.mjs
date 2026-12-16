import assert from 'node:assert/strict';
import test from 'node:test';
import { QUALITY_KEYS, checkPortShape } from '../contract/index.js';
import { createCesiumQuality, errorFactor } from './quality.js';

function event() {
  const listeners = new Set();
  return {
    addEventListener(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    raise: () => [...listeners].forEach((cb) => cb()),
    get size() {
      return listeners.size;
    },
  };
}

class Tileset {
  constructor(error = 16) {
    this.maximumScreenSpaceError = error;
  }
}
class Collection {
  constructor(items = []) {
    this.items = items;
  }
  get length() {
    return this.items.length;
  }
  get(i) {
    return this.items[i];
  }
}

function fixture({
  msaaSupported = true,
  maximumSamples = 8,
  tickStarted,
  gl = null,
  adaptive = false,
  dpr = 1,
  setTimeout: schedule,
  clearTimeout: unschedule,
  settleMs,
} = {}) {
  const primitives = new Collection();
  const scene = {
    preUpdate: event(),
    preRender: event(),
    postRender: event(),
    primitives,
    globe: { maximumScreenSpaceError: 2 },
    msaaSupported,
    msaaSamples: 4,
    shadowMap: { enabled: false },
    requestRenderMode: true,
    pixelRatio: 1,
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
    context: { webgl2: true },
  };
  const widget = {
    scene,
    resolutionScale: 1,
    useBrowserRecommendedResolution: true,
    canvas: new EventTarget(),
  };
  const requests = [];
  let targetFps = 60;
  const frame = {
    requestRender: (reason) => requests.push(reason),
    setTargetFps: (fps) => (targetFps = fps > 0 ? fps : 0),
    diagnostics: () => ({ targetFps, pendingReasons: [], holds: ['flights'] }),
  };
  const errors = [];
  const part = createCesiumQuality(widget, {
    frame,
    report: (error) => errors.push(error),
    isTileset: (p) => p instanceof Tileset,
    isCollection: (p) => p instanceof Collection,
    limits: { maximumTextureSize: 16384, maximumSamples },
    tickStarted,
    gl,
    adaptive,
    devicePixelRatio: () => dpr,
    ...(schedule ? { setTimeout: schedule } : {}),
    ...(unschedule ? { clearTimeout: unschedule } : {}),
    ...(settleMs !== undefined ? { settleMs } : {}),
  });
  const tick = () => {
    scene.preUpdate.raise();
    scene.preRender.raise();
    scene.postRender.raise();
  };
  return {
    ...part,
    quality: part.port,
    scene,
    widget,
    primitives,
    requests,
    errors,
    tick,
  };
}

test('the port has the contract’s members', () => {
  const { quality } = fixture();
  assert.deepEqual(checkPortShape(quality, 'quality', new Set()), []);
});

test('building the port changes nothing in the scene', () => {
  const { scene, widget } = fixture();
  assert.equal(scene.msaaSamples, 4);
  assert.equal(scene.shadowMap.enabled, false);
  assert.equal(scene.globe.maximumScreenSpaceError, 2);
  assert.equal(widget.resolutionScale, 1);
});

test('knobs name contract keys, with the scene’s own values as defaults', () => {
  const { quality } = fixture();
  const knobs = quality.knobs();
  for (const k of knobs) assert.ok(QUALITY_KEYS.includes(k.key), k.key);
  const byKey = Object.fromEntries(knobs.map((k) => [k.key, k]));
  assert.equal(byKey.msaa.default, 4);
  assert.deepEqual(byKey.msaa.options, [0, 2, 4, 8]);
  assert.equal(byKey.shadows.default, false);
  assert.equal(byKey.targetFps.default, 60);
  assert.equal(byKey.pixelRatio.default, 0);
  assert.deepEqual(quality.get(), {
    pixelRatio: 0,
    shadows: false,
    msaa: 4,
    tiles3dDetail: 1,
    terrainDetail: 1,
    targetFps: 60,
  });
});

test('set applies supported keys, asks for a frame and returns the rest', () => {
  const { quality, scene, requests } = fixture();
  const ignored = quality.set({
    msaa: 0,
    shadows: true,
    targetFps: 30,
    atmosphere: 'high',
    milkyWay: 'low',
  });
  assert.deepEqual(ignored, ['atmosphere', 'milkyWay']);
  assert.equal(scene.msaaSamples, 1, 'off is Cesium’s 1');
  assert.equal(scene.shadowMap.enabled, true);
  assert.equal(quality.get().targetFps, 30);
  assert.equal(quality.get().msaa, 0);
  assert.deepEqual(requests, ['quality']);
  quality.set({ msaa: 6 });
  assert.equal(scene.msaaSamples, 4, 'the most samples up to the count asked');
});

test('msaa is not listed, and is ignored, where the context cannot multisample', () => {
  const { quality, scene } = fixture({ msaaSupported: false });
  assert.ok(!quality.knobs().some((k) => k.key === 'msaa'));
  assert.deepEqual(quality.set({ msaa: 8 }), ['msaa']);
  assert.equal(scene.msaaSamples, 4);
  assert.ok(!('msaa' in quality.get()));
  assert.deepEqual(quality.device().msaaSamples, [0]);
});

test('msaa options stop at what the context can draw', () => {
  const { quality } = fixture({ maximumSamples: 4 });
  const msaa = quality.knobs().find((k) => k.key === 'msaa');
  assert.deepEqual(msaa.options, [0, 2, 4]);
});

/**
 * The canvas's backing size as Cesium sizes it (CesiumWidget's
 * configurePixelRatio and configureCanvasSize): CSS size × (1 at the
 * browser's recommended resolution, else devicePixelRatio) × resolutionScale.
 */
export function backingSize(widget, [cssWidth, cssHeight], dpr) {
  const ratio =
    (widget.useBrowserRecommendedResolution === false ? dpr : 1) *
    widget.resolutionScale;
  return [Math.round(cssWidth * ratio), Math.round(cssHeight * ratio)];
}

test('pixelRatio 0 draws a 3x phone at its own resolution, 1170x2532 for 390x844', () => {
  const { quality, widget } = fixture({ dpr: 3 });
  quality.set({ pixelRatio: 0 });
  assert.deepEqual(backingSize(widget, [390, 844], 3), [1170, 2532]);
  quality.set({ pixelRatio: 1.5 });
  assert.deepEqual(backingSize(widget, [390, 844], 3), [585, 1266]);
  quality.set({ pixelRatio: 0 });
  assert.deepEqual(backingSize(widget, [390, 844], 3), [1170, 2532]);
});

test('with adaptive on, frames over budget step the ratio down and on-time ones back up', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { widget, scene, quality } = fixture({ dpr: 3, adaptive: true });
  quality.set({ pixelRatio: 0 });
  const run = (ms, frames) => {
    for (let i = 0; i < frames; i++) {
      now += ms;
      scene.postRender.raise();
    }
  };
  run(1000 / 60, 330); // the 5 s warm-up decides nothing
  assert.deepEqual(backingSize(widget, [390, 844], 3), [1170, 2532]);
  now += 500; // idle
  run(30, 40); // ~1.2 s at 33 fps
  assert.deepEqual(backingSize(widget, [390, 844], 3), [780, 1688], '3 → 2');
  run(30, 40);
  assert.deepEqual(backingSize(widget, [390, 844], 3), [585, 1266], '2 → 1.5');
  run(1000 / 60, 300); // 5 s on time
  assert.deepEqual(
    backingSize(widget, [390, 844], 3),
    [780, 1688],
    'back to 2',
  );
  // A fixed ratio stops the steps.
  quality.set({ pixelRatio: 1 });
  run(30, 80);
  assert.deepEqual(backingSize(widget, [390, 844], 3), [390, 844]);
});

test('with adaptive on, the display’s own ratio asked for by number follows the ladder and snaps back when the view settles', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { widget, scene, quality } = fixture({ dpr: 3, adaptive: true });
  quality.set({ pixelRatio: 3 }); // Ultra on a 3x display
  assert.equal(quality.get().pixelRatio, 3);
  assert.deepEqual(backingSize(widget, [390, 844], 3), [1170, 2532]);
  const run = (ms, frames) => {
    for (let i = 0; i < frames; i++) {
      now += ms;
      scene.postRender.raise();
    }
  };
  run(1000 / 60, 330); // warm-up
  now += 500;
  run(30, 40);
  run(30, 40);
  assert.deepEqual(backingSize(widget, [390, 844], 3), [585, 1266], 'moving');
  now += 4000; // parked past the hold
  run(1000 / 60, 1);
  assert.deepEqual(
    backingSize(widget, [390, 844], 3),
    [1170, 2532],
    'settled: native at once',
  );
  // A ratio under the display's stays fixed.
  quality.set({ pixelRatio: 2 });
  run(30, 80);
  assert.deepEqual(backingSize(widget, [390, 844], 3), [780, 1688]);
});

test('pixelRatio is an absolute ratio; 0 is the display’s own', () => {
  const { quality, widget } = fixture();
  widget.useBrowserRecommendedResolution = false;
  widget.resolutionScale = 0.75;
  quality.set({ pixelRatio: 2 });
  assert.equal(widget.useBrowserRecommendedResolution, true);
  assert.equal(widget.resolutionScale, 2);
  assert.equal(quality.get().pixelRatio, 2);
  quality.set({ pixelRatio: 0 });
  assert.equal(widget.useBrowserRecommendedResolution, false);
  assert.equal(widget.resolutionScale, 1);
  quality.set({ pixelRatio: 'x' });
  assert.equal(quality.get().pixelRatio, 0, 'not a number: left as it was');
});

test('detail scales each tileset’s and the globe’s own error, and gives it back', () => {
  const { quality, scene, primitives } = fixture();
  const google = new Tileset(16);
  const nested = new Tileset(8);
  primitives.items.push(google, new Collection([nested]), { other: true });
  quality.set({ tiles3dDetail: 0, terrainDetail: 0.5 });
  assert.equal(google.maximumScreenSpaceError, 16 * 8);
  assert.equal(nested.maximumScreenSpaceError, 8 * 8);
  assert.equal(scene.globe.maximumScreenSpaceError, 2 * errorFactor(0.5));
  quality.set({ tiles3dDetail: 1, terrainDetail: 1 });
  assert.equal(google.maximumScreenSpaceError, 16);
  assert.equal(nested.maximumScreenSpaceError, 8);
  assert.equal(scene.globe.maximumScreenSpaceError, 2);
  assert.equal(scene.preRender.size, 1, 'no watch at full detail');
});

test('a tileset added while detail is lowered is lowered on the next tick', () => {
  const { quality, primitives, scene, tick } = fixture();
  quality.set({ tiles3dDetail: 0.5 });
  const late = new Tileset(16);
  primitives.items.push(late);
  tick();
  assert.equal(late.maximumScreenSpaceError, 16 * errorFactor(0.5));
  tick();
  assert.equal(late.maximumScreenSpaceError, 16 * errorFactor(0.5), 'once');
  // An error someone sets since is the tileset's own from then on.
  late.maximumScreenSpaceError = 4;
  tick();
  assert.equal(late.maximumScreenSpaceError, 4 * errorFactor(0.5));
  quality.set({ tiles3dDetail: 1 });
  assert.equal(late.maximumScreenSpaceError, 4);
  assert.equal(scene.preRender.size, 1);
});

test('a tileset taken out while lowered gets its own error back', () => {
  const { quality, primitives, tick } = fixture();
  const tileset = new Tileset(16);
  primitives.items.push(tileset);
  quality.set({ tiles3dDetail: 0 });
  primitives.items.length = 0;
  tick();
  assert.equal(tileset.maximumScreenSpaceError, 16);
});

test('frame signals come with each drawn frame and follow the listener rules', () => {
  const { quality, tick, errors, dispose } = fixture();
  const seen = [];
  quality.signals.on('frame', () => {
    throw new Error('listener failure');
  });
  const off = quality.signals.on('frame', (s) => seen.push(s));
  tick();
  assert.equal(errors.length, 1, 'a throw is reported, the rest still run');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].width, 800);
  assert.equal(seen[0].height, 600);
  assert.equal(seen[0].mode, 'demand');
  assert.equal(seen[0].requested, false);
  assert.deepEqual(seen[0].holds, ['flights']);
  assert.ok(seen[0].cpuMs >= 0);
  assert.equal(quality.signals.gpuTiming, 'none');
  off();
  tick();
  assert.equal(seen.length, 1);
  quality.signals.on('frame', (s) => seen.push(s));
  dispose();
  tick();
  assert.equal(seen.length, 1, 'nothing after dispose');
});

/** A WebGL 2 context with timer queries whose results come back when told. */
function timerContext() {
  const ext = { TIME_ELAPSED_EXT: 0x88bf, GPU_DISJOINT_EXT: 0x8fbb };
  const log = [];
  const results = new Map();
  let disjoint = false;
  let made = 0;
  const gl = {
    QUERY_RESULT: 0x8866,
    QUERY_RESULT_AVAILABLE: 0x8867,
    log,
    getExtension: (name) =>
      name === 'EXT_disjoint_timer_query_webgl2' ? ext : null,
    createQuery: () => ({ n: made++ }),
    deleteQuery: (q) => log.push(['delete', q.n]),
    beginQuery: (target, q) => log.push(['begin', q.n]),
    endQuery: () => log.push(['end']),
    getQueryParameter: (q, what) =>
      what === gl.QUERY_RESULT_AVAILABLE ? results.has(q.n) : results.get(q.n),
    getParameter: (what) => (what === ext.GPU_DISJOINT_EXT ? disjoint : null),
    /** Query `n` took `ms` on the GPU. */
    finish: (n, ms) => results.set(n, ms * 1e6),
    setDisjoint: (value) => (disjoint = value),
  };
  return gl;
}

test('with timer queries, drawn frames are timed on the GPU and signals carry the latest', () => {
  const gl = timerContext();
  const { quality, tick, dispose } = fixture({ gl });
  assert.equal(quality.signals.gpuTiming, 'frame');
  assert.equal(quality.device().gpuTimer, true);
  tick();
  assert.deepEqual(gl.log, [], 'nothing timed while no one listens');
  const seen = [];
  quality.signals.on('frame', (s) => seen.push(s));
  tick();
  assert.deepEqual(gl.log, [['begin', 0], ['end']], 'the frame is timed');
  assert.ok(!('gpuMs' in seen[0]), 'none back yet');
  gl.finish(0, 3.5);
  tick();
  assert.equal(seen[1].gpuMs, 3.5, 'the last frame’s, once it is back');
  assert.deepEqual(
    gl.log.slice(2),
    [['begin', 1], ['end']],
    'a new query while the last is out',
  );
  gl.setDisjoint(true);
  gl.finish(1, 99);
  tick();
  assert.deepEqual(gl.log.slice(4), [['begin', 0], ['end']], 'one reused');
  assert.equal(seen[2].gpuMs, 3.5, 'a disjoint timing is dropped');
  dispose();
  assert.ok(
    gl.log.some(([kind]) => kind === 'delete'),
    'queries let go',
  );
});

test('without timer queries the port says so', () => {
  const { quality } = fixture({
    gl: { createQuery() {}, getExtension: () => null },
  });
  assert.equal(quality.signals.gpuTiming, 'none');
  assert.equal(quality.device().gpuTimer, false);
});

test('device and probe describe the context and the browser', () => {
  const { quality } = fixture();
  const facts = quality.device();
  assert.equal(facts.backend, 'webgl2');
  assert.equal(facts.maxTextureSize, 16384);
  assert.equal(facts.gpuTimer, false);
  const probe = quality.probe();
  assert.deepEqual(probe.device, facts);
  assert.equal(typeof probe.browser.touchOnly, 'boolean');
  assert.deepEqual(probe.knobs, quality.knobs());
});

test('probe leaves the window widths out inside a frame', (t) => {
  t.after(() => {
    delete globalThis.top;
    delete globalThis.innerWidth;
    delete globalThis.outerWidth;
  });
  Object.assign(globalThis, { innerWidth: 700, outerWidth: 1440 });
  const { quality } = fixture();
  globalThis.top = globalThis;
  assert.deepEqual(quality.probe().browser.window, {
    innerWidth: 700,
    outerWidth: 1440,
  });
  globalThis.top = {};
  assert.equal(quality.probe().browser.window, undefined);
});

test('a disposed port changes nothing and ignores every key', () => {
  const { quality, scene, dispose } = fixture();
  dispose();
  assert.deepEqual(quality.set({ shadows: true }), ['shadows']);
  assert.equal(scene.shadowMap.enabled, false);
});

test('an unchanged error is not written again, each write resetting Cesium’s memory adjustment', () => {
  const { quality, primitives, tick } = fixture();
  let writes = 0;
  let error = 16;
  const tileset = new Tileset();
  Object.defineProperty(tileset, 'maximumScreenSpaceError', {
    get: () => error,
    set(value) {
      writes += 1;
      error = value;
    },
  });
  primitives.items.push(tileset);
  quality.set({ tiles3dDetail: 0 });
  assert.equal(writes, 1);
  tick();
  tick();
  assert.equal(writes, 1, 'ticks leave the lowered error alone');
});

test('terrain detail alone sets the globe once and watches no tick', () => {
  const { quality, scene } = fixture();
  quality.set({ terrainDetail: 0 });
  assert.equal(scene.globe.maximumScreenSpaceError, 16);
  assert.equal(scene.preRender.size, 1, 'no watch');
});

test('cpu time counts from the tick’s start when the frame port gives it', () => {
  const started = performance.now() - 50;
  const { quality, scene, tick } = fixture({ tickStarted: () => started });
  assert.equal(scene.preUpdate.size, 0, 'no timer of its own');
  const seen = [];
  quality.signals.on('frame', (s) => seen.push(s));
  tick();
  assert.ok(seen[0].cpuMs >= 50);
});

test('lowering detail again scales the tileset’s own error, not the lowered one', () => {
  const { quality, primitives } = fixture();
  const tileset = new Tileset(16);
  primitives.items.push(tileset);
  quality.set({ tiles3dDetail: 0.5 });
  quality.set({ tiles3dDetail: 0 });
  assert.equal(tileset.maximumScreenSpaceError, 16 * 8);
});

test('signals say when the loop runs every frame and when a frame was asked for', () => {
  const { quality, scene, tick } = fixture();
  const seen = [];
  quality.signals.on('frame', (s) => seen.push(s));
  scene.requestRenderMode = false;
  tick();
  assert.equal(seen[0].mode, 'continuous');
});

test('the msaa default stays within what the context can draw', () => {
  const { quality } = fixture({ maximumSamples: 2 });
  const msaa = quality.knobs().find((k) => k.key === 'msaa');
  assert.deepEqual(msaa.options, [0, 2]);
  assert.equal(msaa.default, 2);
  assert.equal(quality.get().msaa, 2);
});

test('a drag on the canvas marks slow, GPU-bound frames as load, so the ratio steps down; the same frames with no input are idle', (t) => {
  const drag = (widget) => {
    const e = new Event('pointermove');
    e.buttons = 1;
    widget.canvas.dispatchEvent(e);
  };
  for (const withInput of [false, true]) {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const { widget, scene, quality } = fixture({ dpr: 4, adaptive: true });
    quality.set({ pixelRatio: 0 });
    for (let i = 0; i < 330; i++) {
      now += 1000 / 60;
      scene.postRender.raise();
    }
    now += 500; // idle
    for (let i = 0; i < 12; i++) {
      now += 300; // one 8K frame every 300 ms, a tiny CPU draw
      if (withInput) drag(widget);
      scene.postRender.raise();
    }
    const [w] = backingSize(widget, [1920, 1080], 4);
    if (withInput) assert.ok(w < 7680, `stepped down under a drag (got ${w})`);
    else assert.equal(w, 7680, 'no input, no camera: idle, not load');
    t.mock.restoreAll();
  }
});

test('on an 8K canvas, pointerdown engage() resizes synchronously, drops MSAA during motion, and restores 4x MSAA + 7680px when parked', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { widget, scene, quality } = fixture({
    dpr: 4,
    msaa: 4,
    adaptive: true,
  });
  let resizes = 0;
  widget.resize = () => {
    resizes++;
    const [w, h] = backingSize(widget, [1920, 1080], 4);
    widget.canvas.width = w;
    widget.canvas.height = h;
    scene.drawingBufferWidth = w;
    scene.drawingBufferHeight = h;
  };
  quality.set({ pixelRatio: 0, msaa: 4 });
  widget.resize();
  assert.equal(widget.canvas.width, 7680);
  assert.equal(scene.msaaSamples, 4);
  // Warm up past WARMUP_MS
  for (let i = 0; i < 330; i++) {
    now += 1000 / 60;
    scene.postRender.raise();
  }
  // Pointerdown engages floor rung immediately and calls widget.resize() synchronously
  now += 500;
  const beforeResizes = resizes;
  widget.canvas.dispatchEvent(new Event('pointerdown'));
  assert.ok(
    resizes > beforeResizes,
    'widget.resize called synchronously on step-down',
  );
  assert.equal(
    widget.canvas.width,
    1920,
    'canvas shrunk synchronously to 1920px',
  );
  assert.equal(scene.msaaSamples, 1, 'MSAA lowered to 1x during 8K motion');
  assert.equal(
    quality.get().msaa,
    4,
    'quality.get().msaa preserves configured 4x MSAA',
  );
  // Idle snap-back restores 7680px and 4x MSAA
  now += 5000;
  scene.postRender.raise();
  widget.resize();
  assert.equal(widget.canvas.width, 7680, 'parked 8K width restored');
  assert.equal(scene.msaaSamples, 4, 'parked 4x MSAA restored');
  t.mock.restoreAll();
});

test('8K parked settle timer restores 7680px + 4x MSAA with a single requestRender when requestRenderMode is idle', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const scheduled = [];
  const schedule = (fn, ms) => {
    const token = { fn, ms, cancelled: false };
    scheduled.push(token);
    return token;
  };
  const unschedule = (token) => {
    if (token) token.cancelled = true;
  };
  const { widget, scene, requests, quality } = fixture({
    dpr: 4,
    adaptive: true,
    setTimeout: schedule,
    clearTimeout: unschedule,
    settleMs: 450,
  });
  widget.resize = () => {
    const [w, h] = backingSize(widget, [1920, 1080], 4);
    widget.canvas.width = w;
    widget.canvas.height = h;
    scene.drawingBufferWidth = w;
    scene.drawingBufferHeight = h;
  };
  quality.set({ pixelRatio: 0, msaa: 4 });
  widget.resize();
  assert.equal(widget.canvas.width, 7680);
  // Pointerdown engages floor rung; pointerup arms settle timer without any postRender firing afterwards.
  now = 6000;
  widget.canvas.dispatchEvent(new Event('pointerdown'));
  assert.equal(widget.canvas.width, 1920);
  assert.equal(scene.msaaSamples, 1);
  now = 6200;
  widget.canvas.dispatchEvent(new Event('pointerup'));
  const rendersBeforeSettle = requests.length;
  // Advance past settleMs and fire the pending timer: NO postRender needed!
  now = 6700;
  const active = scheduled.filter((item) => !item.cancelled);
  assert.equal(active.length, 1, 'exactly one settle timer armed');
  active[0].fn();
  assert.equal(widget.canvas.width, 7680, '7680px restored via settle timer');
  assert.equal(scene.msaaSamples, 4, '4x MSAA restored via settle timer');
  assert.equal(
    requests.length - rendersBeforeSettle,
    1,
    'exactly one render requested',
  );
  assert.equal(
    scheduled.filter((item) => !item.cancelled).length,
    1,
    'no follow-up settle loop armed after restore',
  );
  t.mock.restoreAll();
});

test('8K adaptive motion sets data-gev-adaptive-motion while stepped down and clears it on settle/dispose', (t) => {
  const attrs = new Map();
  const prevDoc = globalThis.document;
  globalThis.document = {
    documentElement: {
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
    },
  };
  try {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const scheduled = [];
    const { widget, quality, dispose } = fixture({
      dpr: 4,
      adaptive: true,
      setTimeout: (fn, ms) => {
        const tok = { fn, ms, cancelled: false };
        scheduled.push(tok);
        return tok;
      },
      clearTimeout: (tok) => {
        if (tok) tok.cancelled = true;
      },
      settleMs: 450,
    });
    widget.resize = () => {
      const [w, h] = backingSize(widget, [1920, 1080], 4);
      widget.canvas.width = w;
      widget.canvas.height = h;
    };
    quality.set({ pixelRatio: 0, msaa: 4 });
    widget.resize();
    assert.equal(attrs.has('data-gev-adaptive-motion'), false);
    now = 6000;
    widget.canvas.dispatchEvent(new Event('pointerdown'));
    assert.equal(attrs.get('data-gev-adaptive-motion'), '1');
    now = 6200;
    widget.canvas.dispatchEvent(new Event('pointerup'));
    now = 6700;
    scheduled
      .filter((x) => !x.cancelled)
      .pop()
      .fn();
    assert.equal(attrs.has('data-gev-adaptive-motion'), false);
    now = 7000;
    widget.canvas.dispatchEvent(new Event('pointerdown'));
    assert.equal(attrs.get('data-gev-adaptive-motion'), '1');
    dispose();
    assert.equal(attrs.has('data-gev-adaptive-motion'), false);
  } finally {
    t.mock.restoreAll();
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
