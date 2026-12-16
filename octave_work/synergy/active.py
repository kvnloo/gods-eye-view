"""Derive two profiles without changing the stock harness or its measurements."""
from pathlib import Path


def inject(source, marker, addition):
    if source.count(marker) != 1:
        raise ValueError(f"Unexpected benchmark source at {marker}")
    return source.replace(marker, addition + "\n" + marker)


stock = Path("octave_work/bench_gev.mjs").read_text()
# Initialize and identify the GPU before either arm. This page loads no app
# resources. Each measured navigation still gets its own cold browser context.
cold = inject(stock, "    const results = [];", """
    const browserSession = await browser.target().createCDPSession();
    const {gpu} = await browserSession.send('SystemInfo.getInfo');
    opts.features = gpu.featureStatus;
    await browserSession.detach();
    const diagnostic = await browser.newPage();
    const renderer = await diagnostic.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      if (!gl) throw Error('WebGL2 unavailable');
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      if (!info) throw Error('No GPU identification');
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.finish();
      return gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    });
    await diagnostic.close();
    if (!/NVIDIA.*L4/.test(renderer)) throw Error(renderer);
    opts.renderer = renderer;
""")
# ArcGIS uses (0,0) at its maximum level as the missing-tile reference.
# Returning the valid Earth tile here causes Cesium to discard every image.
cold = inject(cold, "  const tilePngBase64 = await getSyntheticTilePngBase64();", """
  const noData = await sharp({create: {width:256, height:256, channels:4,
    background: {r:0, g:0, b:0, alpha:0}}}).png().toBuffer();
  missingTile = noData.toString('base64');
""")
cold = inject(cold, "let cachedTilePngBase64 = null;", "let missingTile;")
cold = cold.replace("body: tilePngBase64,", """body: parsed.hostname === 'services.arcgisonline.com' &&
            parsed.pathname.endsWith('/World_Imagery/MapServer/tile/23/0/0')
            ? missingTile : tilePngBase64,""")
cold = inject(cold, "      scenario: scenarioName,", "      renderer: opts.renderer, features: opts.features,")
Path("octave_work/cold.mjs").write_text(cold)

active = cold.replace("width: 1440, height: 900", "width: 1920, height: 1080")
active = active.replace("window-size=1440,900", "window-size=1920,1080")
active = active.replace("page.goto(navUrl,", """page.goto(navUrl +
  (navUrl.includes('?') ? '&' : '?') + 'synergy=1',""")

# The generic empty API fixture lacks the CMR Client-Id preflight that is
# requested at city zoom. Keep all console/page error listeners enabled.
active = inject(active, "      // Any other external endpoint -> fast 204/empty JSON", """
      if (parsed.hostname === 'cmr.earthdata.nasa.gov' && ev.request.method === 'OPTIONS') {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId, responseCode: 204, responseHeaders: [
            {name: 'Access-Control-Allow-Origin', value: '*'},
            {name: 'Access-Control-Allow-Headers', value: 'client-id'},
            {name: 'Access-Control-Allow-Methods', value: 'GET'}
          ]
        });
        return;
      }
""")

active = inject(active, "    // Wait briefly for compositor", """
    await page.waitForSelector('.synergy[data-ready="true"]', {timeout: 15000});
    await page.waitForSelector('[data-first-run-dismiss]', {visible: true, timeout: 5000});
    const mountedAtBoot = await page.evaluate(() =>
      [...document.querySelectorAll('[data-gev-view][data-v-app]')]
        .filter(v => v.children.length && v.dataset.gevView !== 'synergy')
        .map(v => v.dataset.gevView));
    await page.click('[data-first-run-dismiss]');
    await page.waitForSelector('#first-run-launcher', {hidden: true});
    const skip = await page.waitForSelector('#hPop .tbtn:not(.solid)', {
      visible: true, timeout: 2000
    }).catch(() => null);
    if (skip) await skip.click();
    const startWait = performance.now();
    await page.waitForFunction(() => window.__godsEyeView.viewer.scene.globe.tilesLoaded,
      {timeout: 15000}).catch(e => { if (e.name !== 'TimeoutError') throw e; });
    const settleMs = Math.round(performance.now() - startWait);
    const probe = await page.evaluate(() => {
      const viewer = window.__godsEyeView.viewer;
      const gl = viewer.canvas.getContext('webgl2');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      const C = window.__CESIUM__;
      const primitives = viewer.scene.primitives;
      const count = (Type, prefix) => {
        let total = 0;
        for (let i = 0; i < primitives.length; ++i) {
          const group = primitives.get(i);
          if (!(group instanceof Type) || !group.show) continue;
          for (let j = 0; j < group.length; ++j) {
            const item = group.get(j);
            if (item.show && String(item.id).startsWith(prefix)) total++;
          }
        }
        return total;
      };
      const panel = document.querySelector('.synergy').getBoundingClientRect();
      return {
        contextLost: !gl || gl.isContextLost(),
        start: viewer.camera.positionCartographic.longitude,
        sites: count(C.PointPrimitiveCollection, 'synergy/site/'),
        renderer: ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
        tilesLoaded: viewer.scene.globe.tilesLoaded,
        docked: panel.left >= innerWidth * .8 || panel.top >= innerHeight * .8,
        hosts: [...document.querySelectorAll('[data-gev-view][data-v-app]')].map(v => v.dataset.gevView),
        routes: count(C.PolylineCollection, 'synergy/route/'),
        tiers: document.querySelectorAll('.synergy .tier').length,
        heading: document.querySelector('.synergy h2').textContent,
        canvas: [viewer.canvas.width, viewer.canvas.height]
      };
    });
    probe.settleMs = settleMs;
    probe.mountedAtBoot = mountedAtBoot;
""")
active = inject(active, "      const deltas = await startOrbitPromise;", """
      probe.end = await page.evaluate(() =>
        window.__godsEyeView.viewer.camera.positionCartographic.longitude);
""")
active = inject(active, "      idleMetrics = {", """
      probe.governor = await page.evaluate(() => window.__godsEyeView.getRenderGovernorDiagnostics());
""")
active = inject(active, "      scenario: scenarioName,", "      probe,")
Path("octave_work/active.mjs").write_text(active)
