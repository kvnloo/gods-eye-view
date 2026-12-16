// Build each arm from its checkout with the identical benchmark sources.
// node octave_work/bench_multilayer.mjs build A | smoke A | run A B
import puppeteer from 'puppeteer';
import { readFile, appendFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve, extname } from 'node:path';
import assert from 'node:assert/strict';
const [, , mode, A, B] = process.argv;
if (mode === 'build') {
  const { build } = await import('vite');
  await build({
    configFile: false,
    publicDir: false,
    build: {
      outDir: A,
      lib: {
        entry: 'octave_work/multilayer/scene.js',
        formats: ['es'],
        fileName: () => 'scene.js',
      },
    },
  });
  process.exit(0);
}
const smoke = mode === 'smoke';
const waypoints = process.env.DENSE_ROADS === '1' ? 80 : 4;
assert(smoke || (mode === 'run' && B));
const assets = resolve('node_modules/cesium/Build/Cesium');
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/')
    return res.end(
      '<!doctype html><style>*{margin:0}html,body,.cesium-widget,canvas{width:100%;height:100%;overflow:hidden}</style><link rel="icon" href="data:,"><script>window.CESIUM_BASE_URL="/"</script><script type="module" src="/scene.js"></script>',
    );
  const file = resolve(assets, '.' + path);
  try {
    assert(file.startsWith(assets + '/'));
    const data = await readFile(
      path === '/scene.js' ? join(arm, 'scene.js') : file,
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
let arm;
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
async function run() {
  const browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--enable-precise-memory-info',
      '--enable-gpu',
      '--ignore-gpu-blocklist',
      '--use-gl=angle',
      ...(smoke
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
    const errors = [];
    page.on('pageerror', (e) => {
      errors.push(String(e));
      console.error(e);
    });
    page.on('console', (m) => {
      if (m.type() === 'error') {
        errors.push(m.text());
        console.error(m.text());
      }
    });
    await page.setRequestInterception(true);
    page.on('request', (r) =>
      r.url().startsWith(origin + '/') || /^(blob|data):/.test(r.url())
        ? r.continue()
        : r.abort(),
    );
    await page.goto(origin);
    await page.waitForFunction('!!window.runScene');
    const renderer = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      return gl.getParameter(
        gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL,
      );
    });
    const cdp = await browser.target().createCDPSession();
    const { gpu } = await cdp.send('SystemInfo.getInfo');
    const compositing = gpu.featureStatus.gpu_compositing;
    console.error({ renderer, compositing });
    if (!smoke) {
      assert.match(renderer, /NVIDIA.*\bL4\b/i);
      assert.match(compositing, /^enabled/);
    }
    const result = await page.evaluate(
      (s, n) => window.runScene(s, n),
      smoke,
      waypoints,
    );
    assert.deepEqual(errors, []);
    assert.equal(result.rendered_entity_count, 7400);
    return { ...result, renderer, compositing, errors };
  } finally {
    await browser.close();
  }
}
try {
  for (
    let block = 1;
    block <= (smoke ? 1 : Number(process.env.ML_BLOCKS ?? 8));
    block++
  )
    for (const side of smoke ? 'A' : 'ABBA') {
      arm = side === 'A' ? A : B;
      const row = JSON.stringify({ block, side, ...(await run()) });
      console.log(row);
      if (!smoke) await appendFile('runs.jsonl', row + '\n');
    }
} finally {
  server.close();
}
