// Runs in the page. Wait for Cesium's next real draw without changing its scheduler.
export async function zoomDive({ lon, lat, arm }) {
  const C = window.Cesium;
  const scene = await new Promise((resolve, reject) => {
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
  });
  const primitives = scene.primitives;
  let tileset;
  for (let i = 0; i < primitives.length; i++) {
    const p = primitives.get(i);
    if (p instanceof C.Cesium3DTileset) {
      if (tileset) throw new Error('Ambiguous tileset');
      tileset = p;
    }
  }
  if (!tileset || tileset.skipLevels !== (arm === 'control' ? 1 : 2)) {
    throw new Error(
      'Expected Google tileset with requested LOD arm, got skipLevels=' +
        tileset?.skipLevels,
    );
  }

  const visible = new Set();
  const off = tileset.tileVisible.addEventListener((tile) => {
    const url = tile.content?.url;
    if (url) visible.add(new URL(url, location.href).pathname);
  });
  // Read the scene canvas during the last draw, before the browser clears it.
  // A thumbnail excludes independent HUD animation and preserves the full view.
  const capture = document.createElement('canvas');
  capture.width = 128;
  capture.height = 72;
  const ctx = capture.getContext('2d');
  const start = performance.now();
  let last = start,
    stall = 0,
    missing = false,
    steady = 0,
    frames = 0,
    blank = 0;
  // Move to an uncached footprint and descend from 1,500 m to 250 m in 1.5 s.
  // Integrate elapsed time between draws while Cesium reports unmet tile demand.
  try {
    while (steady < 5) {
      const t = Math.min(1, (performance.now() - start) / 1500);
      if (performance.now() - start > 60000)
        throw new Error('Dive failed to settle');
      scene.camera.setView({
        destination: C.Cartesian3.fromDegrees(lon + 0.05, lat, 1500 * 6 ** -t),
        orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
      });
      visible.clear();
      await new Promise((resolve) => {
        const remove = scene.postRender.addEventListener(() => {
          remove();
          if (steady === 4) ctx.drawImage(scene.canvas, 0, 0, 128, 72);
          resolve();
        });
        scene.requestRender();
      });
      const now = performance.now();
      if (missing) stall += now - last;
      last = now;
      missing = !tileset.tilesLoaded;
      frames++;
      if (!visible.size) blank++;
      steady = t === 1 && !missing && visible.size ? steady + 1 : 0;
    }
    return {
      tile_miss_stall_ms: stall,
      zoom_dive: {
        arm,
        rgba: btoa(
          String.fromCharCode(...ctx.getImageData(0, 0, 128, 72).data),
        ),
        frames,
        blank,
        duration_ms: last - start,
        height: scene.camera.positionCartographic.height,
        visible: [...visible].sort(),
        skipLevels: tileset.skipLevels,
        sse: tileset.maximumScreenSpaceError,
        width: scene.drawingBufferWidth,
        height_px: scene.drawingBufferHeight,
      },
    };
  } finally {
    off();
  }
}
