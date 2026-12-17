/**
 * One camera episode, run inside the page (`page.evaluate(runEpisode, spec)`).
 * Self-contained: it may not close over anything in this module.
 *
 * spec = {
 *   scenario: 'zoom_dive' | 'orbit' | 'pan' | 'fly_to',
 *   cell: { lon, lat },          // a cold depth-4 cell centre
 *   knobs: { move: {...}, settle: {...} } | null,  // null: leave the app's own settings
 *   timeoutMs, thumb,            // thumb: capture a 128x72 RGBA of the last steady draw
 * }
 * Knob names are Cesium3DTileset properties, plus `maximumRequests` and
 * `requestsByServer` (tile.googleapis.com:443) on Cesium.RequestScheduler.
 * Each phase lists only the knobs it changes from the values found at the
 * start: `move` applies while the camera script runs, `settle` after it
 * stops (and while a warm start loads); both are restored to the values found at the start once the episode ends.
 *
 * Each drawn frame adds a row; the episode ends after 5 steady frames
 * (camera stopped, tilesLoaded, something visible). tile_miss_stall_ms
 * integrates the time between draws while the tileset reports unmet demand,
 * as PR #359's zoom dive did; settle_ms is the time to the first steady frame.
 */
export async function runEpisode(spec) {
  const C = window.__CESIUM__ || window.Cesium;
  if (!C) throw new Error('No Cesium global');
  const scene =
    window.__godsEyeView?.viewer?.scene ||
    (await new Promise((resolve, reject) => {
      const render = C.Scene.prototype.render;
      const timer = setTimeout(() => {
        C.Scene.prototype.render = render;
        reject(new Error('No Cesium scene'));
      }, 5000);
      C.Scene.prototype.render = function (...args) {
        C.Scene.prototype.render = render;
        clearTimeout(timer);
        resolve(this);
        return render.apply(this, args);
      };
      window.__CESIUM_SCENE_POKE__ = true;
    }));
  let tileset;
  for (let i = 0; i < scene.primitives.length; i++) {
    const p = scene.primitives.get(i);
    if (p instanceof C.Cesium3DTileset) {
      if (tileset) throw new Error('Ambiguous tileset');
      tileset = p;
    }
  }
  if (!tileset) throw new Error('No tileset');
  const RS = C.RequestScheduler;
  const HOST = 'tile.googleapis.com:443';
  const KNOBS = [
    'maximumScreenSpaceError',
    'skipLevelOfDetail',
    'baseScreenSpaceError',
    'skipScreenSpaceErrorFactor',
    'skipLevels',
    'immediatelyLoadDesiredLevelOfDetail',
    'loadSiblings',
    'cullRequestsWhileMoving',
    'cullRequestsWhileMovingMultiplier',
    'progressiveResolutionHeightFraction',
    'foveatedScreenSpaceError',
    'foveatedConeSize',
    'foveatedTimeDelay',
    'dynamicScreenSpaceError',
    'dynamicScreenSpaceErrorDensity',
    'dynamicScreenSpaceErrorFactor',
  ];
  const read = () => {
    const k = {};
    for (const n of KNOBS) k[n] = tileset[n];
    k.maximumRequests = RS.maximumRequests;
    k.requestsByServer = RS.requestsByServer[HOST] ?? null;
    return k;
  };
  const apply = (k) => {
    for (const [n, v] of Object.entries(k || {})) {
      if (n === 'maximumRequests') RS.maximumRequests = v;
      else if (n === 'requestsByServer') {
        if (v === null) delete RS.requestsByServer[HOST];
        else RS.requestsByServer[HOST] = v;
      } else if (KNOBS.includes(n)) tileset[n] = v;
      else throw new Error('Unknown knob ' + n);
    }
  };
  const defaults = read();

  const D2R = Math.PI / 180;
  const { lon, lat } = spec.cell;
  const mPerDegLon = 111320 * Math.cos(lat * D2R);
  const scripts = {
    // PR #359's dive: top-down, 1,500 m to 250 m in 1.5 s over a cold cell.
    zoom_dive: {
      D: 1.5,
      warm: false,
      pose: (u) => ({ lon, lat, h: 1500 * 6 ** -u, heading: 0, pitch: -90 }),
    },
    // A quarter orbit around the cell centre at 250 m, looking at it.
    orbit: {
      D: 3,
      warm: true,
      pose: (u) => {
        const th = (Math.PI / 2) * u;
        return {
          lon: lon - (300 * Math.sin(th)) / mPerDegLon,
          lat: lat - (300 * Math.cos(th)) / 110540,
          h: 250,
          heading: th / D2R,
          pitch: -40,
        };
      },
    },
    // A 1 km pan east at 400 m.
    pan: {
      D: 2.5,
      warm: true,
      pose: (u) => ({
        lon: lon - 0.006 + 0.012 * u,
        lat,
        h: 400,
        heading: 90,
        pitch: -60,
      }),
    },
    // A flight from 2,500 m into the cell at 250 m, pitching up as it lands.
    fly_to: {
      D: 3,
      warm: false,
      pose: (u) => {
        const s = u * u * (3 - 2 * u);
        return {
          lon: lon - 0.015 * (1 - s),
          lat,
          h: 2500 * 10 ** -s,
          heading: 0,
          pitch: -90 + 30 * s,
        };
      },
    },
  };
  const script = scripts[spec.scenario];
  if (!script) throw new Error('Unknown scenario ' + spec.scenario);
  const setPose = (p) =>
    scene.camera.setView({
      destination: C.Cartesian3.fromDegrees(p.lon, p.lat, p.h),
      orientation: { heading: p.heading * D2R, pitch: p.pitch * D2R, roll: 0 },
    });
  const visible = new Set();
  const offVisible = tileset.tileVisible.addEventListener((tile) => {
    const url = tile.content?.url;
    if (url) visible.add(new URL(url, location.href).pathname);
  });
  const draw = (beforeDraw) =>
    new Promise((resolve) => {
      const remove = scene.postRender.addEventListener(() => {
        remove();
        beforeDraw?.();
        resolve(performance.now());
      });
      scene.requestRender();
    });
  const capture = document.createElement('canvas');
  capture.width = 128;
  capture.height = 72;
  const ctx = capture.getContext('2d', { willReadFrequently: true });
  const stats = () => {
    const s = tileset.statistics || {};
    return [
      s.numberOfPendingRequests ?? -1,
      s.numberOfTilesProcessing ?? -1,
      s.selected ?? -1,
      s.visited ?? -1,
      s.numberOfAttemptedRequests ?? -1,
    ];
  };
  const pos = () => scene.camera.positionWC.clone();

  try {
    if (spec.knobs) apply({ ...defaults, ...spec.knobs.settle });
    let warmFrames = 0;
    if (script.warm) {
      // Park at the start pose and let it load before the clock starts.
      setPose(script.pose(0));
      const end = performance.now() + 30000;
      let ok = 0;
      while (ok < 3 && performance.now() < end) {
        visible.clear();
        await draw();
        warmFrames++;
        ok = tileset.tilesLoaded && visible.size ? ok + 1 : 0;
      }
    }
    if (spec.knobs) apply({ ...defaults, ...spec.knobs.move });
    const rows = [];
    const start = performance.now();
    const startWall = Date.now();
    let last = start;
    let lastPos = pos();
    let stall = 0;
    let missing = false;
    let steady = 0;
    let frames = 0;
    let blank = 0;
    let settleAt = null;
    let phase = 'move';
    let moveFrames = 0;
    while (steady < 5) {
      const el = performance.now() - start;
      if (el > (spec.timeoutMs || 60000))
        throw new Error('Episode failed to settle: ' + spec.scenario);
      const u = Math.min(1, el / (1000 * script.D));
      if (u === 1 && phase === 'move') {
        phase = 'settle';
        if (spec.knobs) apply({ ...defaults, ...spec.knobs.settle });
      }
      setPose(script.pose(u));
      visible.clear();
      const now = await draw(
        steady === 4 && spec.thumb
          ? () => ctx.drawImage(scene.canvas, 0, 0, 128, 72)
          : null,
      );
      const dt = now - last;
      if (missing) stall += dt;
      last = now;
      const p = pos();
      const speed =
        (C.Cartesian3.distance(p, lastPos) / Math.max(dt, 1)) * 1000;
      lastPos = p;
      missing = !tileset.tilesLoaded;
      frames++;
      if (phase === 'move') moveFrames++;
      if (!visible.size) blank++;
      const isSteady = phase === 'settle' && !missing && visible.size > 0;
      if (isSteady && steady === 0) settleAt = now - start;
      steady = isSteady ? steady + 1 : 0;
      if (!isSteady && settleAt !== null && steady === 0) settleAt = null;
      rows.push([
        Math.round(now - start),
        Math.round(dt),
        Math.round(scene.camera.positionCartographic.height),
        Math.round(speed),
        phase === 'move' ? 1 : 0,
        missing ? 0 : 1,
        ...stats(),
        visible.size,
        scene.drawingBufferWidth,
      ]);
    }
    const depthHist = {};
    for (const v of visible) {
      const m = v.match(/\/glb\/(\d+)\//);
      if (m) depthHist[m[1]] = (depthHist[m[1]] || 0) + 1;
    }
    const out = {
      scenario: spec.scenario,
      start_wall: startWall,
      warm_frames: warmFrames,
      tile_miss_stall_ms: stall,
      settle_ms: settleAt,
      duration_ms: last - start,
      frames,
      move_frames: moveFrames,
      blank,
      visible: [...visible].sort(),
      visible_depths: depthHist,
      height: scene.camera.positionCartographic.height,
      width: scene.drawingBufferWidth,
      height_px: scene.drawingBufferHeight,
      sse: tileset.maximumScreenSpaceError,
      knobs_seen: read(),
      columns: [
        't',
        'dt',
        'h',
        'speed',
        'moving',
        'loaded',
        'pending',
        'processing',
        'selected',
        'visited',
        'attempted',
        'visible',
        'bufw',
      ],
      rows,
    };
    if (spec.thumb)
      out.rgba = btoa(
        String.fromCharCode(...ctx.getImageData(0, 0, 128, 72).data),
      );
    return out;
  } finally {
    offVisible();
    if (spec.knobs) apply(defaults);
  }
}
