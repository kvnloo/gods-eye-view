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
cold = inject(cold, "      scenario: scenarioName,", "      renderer: opts.renderer,")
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
      [...document.querySelectorAll('[data-gev-view]')].filter(v => v.children.length).length);
    await page.click('[data-first-run-dismiss]');
    await page.waitForSelector('#first-run-launcher', {hidden: true});
    const skip = await page.waitForSelector('#hPop .tbtn:not(.solid)', {
      visible: true, timeout: 2000
    }).catch(() => null);
    if (skip) await skip.click();
    const probe = await page.evaluate(() => {
      const viewer = window.__godsEyeView.viewer;
      const gl = viewer.canvas.getContext('webgl2');
      const entities = viewer.entities.values;
      return {
        contextLost: !gl || gl.isContextLost(),
        start: viewer.camera.positionCartographic.longitude,
        sites: entities.filter(e => e.point).length,
        routes: entities.filter(e => e.polyline).length,
        tiers: document.querySelectorAll('.synergy .tier').length,
        heading: document.querySelector('.synergy h2').textContent,
        canvas: [viewer.canvas.width, viewer.canvas.height]
      };
    });
    probe.renderer = opts.renderer;
    probe.mountedAtBoot = mountedAtBoot;
""")
active = inject(active, "      const deltas = await startOrbitPromise;", """
      probe.end = await page.evaluate(() =>
        window.__godsEyeView.viewer.camera.positionCartographic.longitude);
""")
active = inject(active, "      scenario: scenarioName,", "      probe,")
Path("octave_work/active.mjs").write_text(active)
