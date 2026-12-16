// Heap-allocation profile of the multilayer scene (sampling profiler incl. collected objects).
// node octave_work/multilayer/profile_heap.mjs <armDir> [swiftshader]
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
  protocolTimeout: 1500000,
  args: [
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
  await cdp.send('HeapProfiler.startSampling', {
    samplingInterval: 2048,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  const result = await page.evaluate(
    (w) => window.runScene(false, w),
    waypoints,
  );
  const { profile } = await cdp.send('HeapProfiler.stopSampling');
  const by = new Map();
  let total = 0;
  const nm = (f) => `${f.functionName || '(anon)'}:${f.lineNumber}`;
  (function walk(n, chain) {
    const f = n.callFrame;
    const c = [...chain, nm(f)].slice(-4);
    const key = `${f.functionName || '(anon)'} ${f.url.replace(origin, '')}:${f.lineNumber}  <- ${c.slice(0, -1).reverse().join(' <- ')}`;
    by.set(key, (by.get(key) ?? 0) + n.selfSize);
    total += n.selfSize;
    n.children.forEach((ch) => walk(ch, c));
  })(profile.head, []);
  const own = new Map();
  let ownTotal = 0;
  (function walk2(n, owner) {
    const f = n.callFrame;
    const ln = f.lineNumber;
    let o = owner;
    if (ln >= 285083) o = 'HARNESS ' + (f.functionName || '(anon)') + ':' + ln;
    else if (ln >= 268926 && f.url.endsWith('scene.js'))
      o = 'PRODUCT ' + (f.functionName || '(anon)') + ':' + ln;
    else if (!owner) o = null;
    const sz = n.selfSize;
    const key = o ?? 'CESIUM/other-root';
    own.set(key, (own.get(key) ?? 0) + sz);
    ownTotal += sz;
    n.children.forEach((ch) => walk2(ch, o));
  })(profile.head, null);
  console.log('--- by nearest product/harness ancestor (deepest wins) ---');
  [...own]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .forEach(([k, v]) =>
      console.log((v / 1048576).toFixed(2).padStart(8), 'MB', k),
    );
  console.log(
    'heap_used_mb',
    result.js_heap_used_mb,
    'p95',
    result.orbit_p95_ms,
    'idle',
    result.idle_gpu_fps,
    'sampled_total_MB',
    (total / 1048576).toFixed(1),
  );
  [...by]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 45)
    .forEach(([k, v]) =>
      console.log((v / 1048576).toFixed(2).padStart(8), 'MB', k),
    );
} finally {
  await browser.close();
  server.close();
}
