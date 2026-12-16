// Used heap against live heap of the multilayer scene: the bench's own reading, then after forced GCs.
// TRACE_GC=1 also prints V8's GC trace. node octave_work/multilayer/heap_probe.mjs <armDir> [swiftshader|gpu]
import puppeteer from 'puppeteer';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve, extname } from 'node:path';
const [, , arm, mode = 'gpu'] = process.argv;
const waypoints = process.env.DENSE_ROADS === '0' ? 4 : 80;
const assets = resolve('node_modules/cesium/Build/Cesium');
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/')
    return res.end(
      '<!doctype html><style>*{margin:0}html,body,.cesium-widget,canvas{width:100%;height:100%;overflow:hidden}</style><link rel="icon" href="data:,"><script>window.CESIUM_BASE_URL="/"</script><script type="module" src="/scene.js"></script>',
    );
  try {
    const data = await readFile(
      path === '/scene.js'
        ? join(arm, 'scene.js')
        : resolve(assets, '.' + path),
    );
    res.setHeader(
      'Content-Type',
      {
        '.js': 'text/javascript',
        '.json': 'application/json',
        '.wasm': 'application/wasm',
      }[extname(path)] ?? 'application/octet-stream',
    );
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await puppeteer.launch({
  headless: true,
  dumpio: !!process.env.TRACE_GC,
  protocolTimeout: 1500000,
  args: [
    ...(process.env.TRACE_GC ? ['--js-flags=--trace-gc'] : []),
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--enable-precise-memory-info',
    '--enable-gpu',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    ...(mode === 'swiftshader'
      ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
      : [
          '--use-angle=gl-egl',
          '--disable-software-rasterizer',
          '--disable-gpu-sandbox',
        ]),
  ],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });
  page.on('pageerror', (e) => console.error('pageerror', e));
  await page.setRequestInterception(true);
  page.on('request', (r) =>
    r.url().startsWith(origin + '/') || /^(blob|data):/.test(r.url())
      ? r.continue()
      : r.abort(),
  );
  await page.goto(origin);
  await page.waitForFunction('!!window.runScene');
  const cdp = await page.createCDPSession();
  await cdp.send('HeapProfiler.enable');
  const mem = () => page.evaluate(() => performance.memory.usedJSHeapSize / 1048576);
  const before = await mem();
  const result = await page.evaluate((w) => window.runScene(false, w), waypoints);
  const after = await mem();
  await cdp.send('HeapProfiler.collectGarbage');
  const gc1 = await mem();
  await cdp.send('HeapProfiler.collectGarbage');
  const gc2 = await mem();
  console.log(JSON.stringify({ before, runScene_reading: result.js_heap_used_mb, after, afterGC: gc1, afterGC2: gc2, p95: result.orbit_p95_ms, idle: result.idle_gpu_fps }));
} finally {
  await browser.close();
  server.close();
}
