// Render the real built app without external providers or API keys.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import puppeteer from 'puppeteer';
import sharp from 'sharp';
import { preview } from 'vite';

const output = resolve(process.argv[2] ?? 'factory-globe.png');
const server = await preview({
  build: { outDir: process.argv[3] ?? 'dist' },
  preview: { host: '127.0.0.1', port: 0, strictPort: true },
});
let browser;
try {
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    defaultViewport: { width: 1024, height: 768 },
  });
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    return url.origin === origin || ['blob:', 'data:'].includes(url.protocol)
      ? request.continue()
      : request.abort();
  });
  const response = await page.goto(`${origin}/?welcome=0#lat=35&lon=-90&alt=22000000&heading=0&pitch=-90`);
  assert.equal(response?.status(), 200, 'production home page');
  await page.waitForFunction(() => {
    const scene = window.__godsEyeView?.viewer?.scene;
    const loader = document.getElementById('loading-screen');
    return scene?.globe?.show && scene.canvas.width > 512 && (!loader || loader.classList.contains('hidden'));
  }, { timeout: 90_000 });
  const render = async show => page.evaluate(async visible => {
    const scene = window.__godsEyeView.viewer.scene;
    scene.globe.show = visible;
    await new Promise(resolve => {
      const unsubscribe = scene.postRender.addEventListener(() => {
        unsubscribe();
        resolve();
      });
      // If the render governor owns the loop, invalidate it too.
      window.__godsEyeView.requestRender?.('factory-globe-smoke');
      scene.requestRender();
    });
  }, show);
  // Compare a fixed central crop against a real negative control (globe hidden).
  // Chrome compositing includes HUD, which also appears in the negative control.
  const clip = { x: 384, y: 256, width: 256, height: 256 };
  await render(true);
  const withGlobe = await page.screenshot({ clip });
  await page.screenshot({ path: output });
  await render(false);
  const withoutGlobe = await page.screenshot({ clip });
  const pixels = async image => sharp(Buffer.from(image)).removeAlpha().raw().toBuffer();
  const a = await pixels(withGlobe);
  const b = await pixels(withoutGlobe);
  assert.equal(a.length, b.length);
  let changed = 0;
  for (let i = 0; i < a.length; i += 3) {
    if (Math.max(...[0, 1, 2].map(k => Math.abs(a[i + k] - b[i + k]))) > 24) changed++;
  }
  const fraction = changed * 3 / a.length;
  console.log(JSON.stringify({ changedPixels: changed, fraction, screenshot: output }));
  assert.ok(fraction >= 0.2, 'globe must change at least 20% of the central crop');
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
