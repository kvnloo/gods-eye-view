#!/usr/bin/env node
/**
 * Stream 9 (gev-opt-field-lite-sw) companion CDP benchmark:
 * - mobile_4g_warm: repeat Mobile 4G visit (5 Mbps, 70ms RTT, 2x CPU) after priming load
 * - mobile_4g_field_lite: explicit `?fieldLite=1` under Mobile 4G (TBT, heap <= 55 MiB, composite)
 * - offline_reload: prime -> CDP Network.emulateNetworkConditions({ offline: true }) -> reload `/?fieldLite=1`
 *
 * Uses the exact same keyless vite preview server, deterministic external tile/font stubs,
 * WebGL draw instrumentation, and sharp non-blank pixel check as frozen bench_gev.mjs.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    repoRoot: REPO_ROOT,
    scenarios: ['mobile_4g_warm', 'mobile_4g_field_lite'],
    seed: 0,
    timeoutMs: 45_000,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo-root') opts.repoRoot = path.resolve(argv[++i]);
    else if (a === '--scenarios')
      opts.scenarios = argv[++i].split(',').filter(Boolean);
    else if (a === '--seed') opts.seed = Number(argv[++i]) || 0;
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]) || 45_000;
    else if (a === '--verbose') opts.verbose = true;
  }
  return opts;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { method: 'GET' });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Preview server not ready at ${url}`);
}

function startPreviewServer(repoRoot, port) {
  const env = {
    ...process.env,
    GOOGLE_MAPS_API_KEY: '',
    CESIUM_ION_TOKEN: '',
    VITE_GOOGLE_MAPS_API_KEY: '',
    VITE_CESIUM_ION_TOKEN: '',
    NODE_ENV: 'production',
  };
  const viteBin = path.join(repoRoot, 'node_modules', '.bin', 'vite');
  const child = spawn(
    viteBin,
    ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return {
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

let cachedTilePngBase64 = null;
async function getSyntheticTilePngBase64() {
  if (cachedTilePngBase64) return cachedTilePngBase64;
  const w = 256;
  const h = 256;
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 3;
      const land = Math.sin(x * 0.05) * Math.cos(y * 0.05) > 0.15;
      buf[idx] = land ? 56 + ((x + y) & 31) : 18 + (y >> 3);
      buf[idx + 1] = land ? 112 + ((x * 2) & 31) : 52 + (x >> 3);
      buf[idx + 2] = land ? 68 + ((y * 2) & 15) : 118 + ((x + y) & 31);
    }
  }
  const png = await sharp(buf, { raw: { width: w, height: h, channels: 3 } })
    .png({ compressionLevel: 4 })
    .toBuffer();
  cachedTilePngBase64 = png.toString('base64');
  return cachedTilePngBase64;
}

const SYNTHETIC_FONT_CSS = Buffer.from(
  '/* synthetic font css */\nbody { --gev-font-loaded: 1; }\n',
).toString('base64');

async function analyzeScreenshotBuffer(pngBuf) {
  const { data, info } = await sharp(pngBuf)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const x0 = Math.floor(width * 0.2);
  const x1 = Math.floor(width * 0.8);
  const y0 = Math.floor(height * 0.2);
  const y1 = Math.floor(height * 0.8);
  let count = 0;
  let nonDark = 0;
  let sumLum = 0;
  let sumLumSq = 0;
  const buckets = new Set();
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const idx = (y * width + x) * channels;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumLum += lum;
      sumLumSq += lum * lum;
      if (lum > 14) nonDark += 1;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      count += 1;
    }
  }
  const meanLum = count ? sumLum / count : 0;
  const variance = count
    ? Math.max(0, sumLumSq / count - meanLum * meanLum)
    : 0;
  const stdLum = Math.sqrt(variance);
  const nonDarkRatio = count ? nonDark / count : 0;
  const nonBlank =
    nonDarkRatio > 0.05 && stdLum > 4.0 && buckets.size >= 8 ? 1 : 0;
  return {
    nonBlank,
    nonDarkRatio: Number(nonDarkRatio.toFixed(4)),
    stdLum: Number(stdLum.toFixed(2)),
    colorBuckets: buckets.size,
  };
}

async function installExternalInterceptor(cdp, tilePngBase64) {
  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: 'https://*', requestStage: 'Request' },
      { urlPattern: 'http://*', requestStage: 'Request' },
    ],
  });
  cdp.on('Fetch.requestPaused', async (ev) => {
    try {
      const parsed = new URL(ev.request.url);
      if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId });
        return;
      }
      if (parsed.hostname.includes('fonts.googleapis.com')) {
        await new Promise((r) => setTimeout(r, 60));
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'text/css; charset=utf-8' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          body: SYNTHETIC_FONT_CSS,
        });
        return;
      }
      if (
        parsed.hostname.includes('arcgisonline.com') ||
        parsed.hostname.includes('openstreetmap.org') ||
        /\.(png|jpg|jpeg|webp)(\?|$)/i.test(parsed.pathname)
      ) {
        await new Promise((r) => setTimeout(r, 15));
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'image/png' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          body: tilePngBase64,
        });
        return;
      }
      await cdp.send('Fetch.fulfillRequest', {
        requestId: ev.requestId,
        responseCode: 200,
        responseHeaders: [
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Access-Control-Allow-Origin', value: '*' },
        ],
        body: Buffer.from('{}').toString('base64'),
      });
    } catch {
      try {
        await cdp.send('Fetch.failRequest', {
          requestId: ev.requestId,
          errorReason: 'Aborted',
        });
      } catch {
        // ignore
      }
    }
  });
}

const MOBILE_4G_NET = {
  offline: false,
  latency: 70,
  downloadThroughput: (5 * 1024 * 1024) / 8,
  uploadThroughput: (1.5 * 1024 * 1024) / 8,
};

const SCENARIOS = {
  mobile_4g_warm: {
    viewport: {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    },
    network: MOBILE_4G_NET,
    cpuRate: 2,
    warm: true,
    offline: false,
    query: '',
  },
  mobile_4g_field_lite: {
    viewport: {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    },
    network: MOBILE_4G_NET,
    cpuRate: 2,
    warm: false,
    offline: false,
    query: 'fieldLite=1',
  },
  offline_reload: {
    viewport: {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    },
    network: {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    },
    cpuRate: 1,
    warm: true,
    offline: true,
    query: 'fieldLite=1',
  },
};

async function runScenario(browser, baseUrl, name, opts, tilePngBase64) {
  const profile = SCENARIOS[name];
  if (!profile) throw new Error(`Unknown scenario: ${name}`);
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const cdp = await page.createCDPSession();
  try {
    await page.setViewport(profile.viewport);
    await cdp.send('Network.enable');
    await cdp.send('Performance.enable');
    if (!profile.offline) {
      await installExternalInterceptor(cdp, tilePngBase64);
    }

    if (profile.warm) {
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
      await page.goto(baseUrl, { waitUntil: 'load', timeout: opts.timeoutMs });
      await page
        .waitForFunction(
          () => {
            const el = document.getElementById('loading-screen');
            return (
              el &&
              (el.classList.contains('hidden') ||
                parseFloat(getComputedStyle(el).opacity) < 0.15)
            );
          },
          { timeout: opts.timeoutMs },
        )
        .catch(() => {});
      // Wait briefly for SW activation if supported (same 300ms window as desktop_warm; 500ms for offline smoke)
      await new Promise((r) => setTimeout(r, profile.offline ? 600 : 300));
    }

    await page.evaluateOnNewDocument(() => {
      window.__gevBench = {
        fcpMs: null,
        longTasks: [],
        firstCanvasMs: null,
        firstGlobeFrameMs: null,
        firstCesiumDrawMs: null,
        coverHiddenMs: null,
        gpuDrawFrames: 0,
        _lastDrawTs: -1,
      };
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (
              e.name === 'first-contentful-paint' &&
              window.__gevBench.fcpMs === null
            ) {
              window.__gevBench.fcpMs = e.startTime;
            }
          }
        }).observe({ type: 'paint', buffered: true });
      } catch {}
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            window.__gevBench.longTasks.push({
              start: e.startTime,
              duration: e.duration,
            });
          }
        }).observe({ type: 'longtask', buffered: true });
      } catch {}
      const isGlobeCanvas = (gl) =>
        gl.canvas.closest?.('#startup-globe-host, #cesiumContainer');
      const trackedCanvases = new WeakSet();
      const thumbnail = document.createElement('canvas');
      thumbnail.width = thumbnail.height = 12;
      const pixels = thumbnail.getContext('2d', { willReadFrequently: true });
      const measureGlobeFrame = (canvas) => {
        trackedCanvases.delete(canvas);
        if (!canvas.isConnected || !canvas.width || !canvas.height || !pixels)
          return;
        pixels.clearRect(0, 0, 12, 12);
        pixels.drawImage(canvas, 0, 0, 12, 12);
        const { data } = pixels.getImageData(0, 0, 12, 12);
        let lit = 0;
        let darkest = 255;
        let brightest = 0;
        for (let i = 0; i < data.length; i += 4) {
          const light = Math.max(data[i], data[i + 1], data[i + 2]);
          if (data[i + 3] && light > 24) lit += 1;
          darkest = Math.min(darkest, light);
          brightest = Math.max(brightest, light);
        }
        if (lit >= 8 && brightest - darkest >= 24) {
          const now = performance.now();
          if (window.__gevBench.firstGlobeFrameMs === null)
            window.__gevBench.firstGlobeFrameMs = now;
          if (
            window.__gevBench.firstCesiumDrawMs === null &&
            canvas.closest?.('#cesiumContainer')
          ) {
            window.__gevBench.firstCesiumDrawMs = now;
          }
        }
      };
      const watchGlobeDraw = (gl) => {
        const needGlobe = window.__gevBench.firstGlobeFrameMs === null;
        const needCesium =
          window.__gevBench.firstCesiumDrawMs === null &&
          gl.canvas.closest?.('#cesiumContainer');
        if ((!needGlobe && !needCesium) || !isGlobeCanvas(gl)) return;
        if (!trackedCanvases.has(gl.canvas)) {
          trackedCanvases.add(gl.canvas);
          requestAnimationFrame(() => measureGlobeFrame(gl.canvas));
        }
      };
      const bumpGpu = (gl) => {
        watchGlobeDraw(gl);
        if (!gl.canvas.closest?.('#cesiumContainer')) return;
        const now = performance.now();
        if (now - window.__gevBench._lastDrawTs > 4) {
          window.__gevBench.gpuDrawFrames += 1;
          window.__gevBench._lastDrawTs = now;
        }
      };
      const gl2 = window.WebGL2RenderingContext?.prototype;
      const blitFramebuffer = gl2?.blitFramebuffer;
      if (blitFramebuffer) {
        gl2.blitFramebuffer = function (...args) {
          const result = blitFramebuffer.apply(this, args);
          if (args[8] & this.COLOR_BUFFER_BIT) watchGlobeDraw(this);
          return result;
        };
      }
      for (const Ctor of [
        window.WebGLRenderingContext,
        window.WebGL2RenderingContext,
      ]) {
        if (!Ctor?.prototype) continue;
        for (const fn of ['drawElements', 'drawArrays']) {
          const orig = Ctor.prototype[fn];
          if (orig) {
            Ctor.prototype[fn] = function (...args) {
              const res = orig.apply(this, args);
              bumpGpu(this);
              return res;
            };
          }
        }
      }
      let sawEl = false;
      const watch = () => {
        const b = window.__gevBench;
        if (b.firstCanvasMs === null) {
          const c = document.querySelector('canvas');
          if (c && c.width > 0 && c.height > 0)
            b.firstCanvasMs = performance.now();
        }
        if (b.coverHiddenMs === null) {
          const el = document.getElementById('loading-screen');
          if (el) sawEl = true;
          if (
            sawEl &&
            (!el ||
              el.classList.contains('hidden') ||
              getComputedStyle(el).display === 'none' ||
              parseFloat(getComputedStyle(el).opacity) < 0.1)
          ) {
            b.coverHiddenMs = performance.now();
          }
        }
        if (b.firstCanvasMs === null || b.coverHiddenMs === null)
          requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
    });

    await cdp.send('Network.setCacheDisabled', {
      cacheDisabled: !profile.warm,
    });
    await cdp.send('Network.emulateNetworkConditions', profile.network);
    if (profile.cpuRate > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', {
        rate: profile.cpuRate,
      });
    }

    const consoleErrors = [];
    const pageErrors = [];
    const failedLocal = [];
    let fromServiceWorkerCount = 0;
    let totalEncodedBytes = 0;
    const reqs = new Map();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (
          !/\/api\/|Failed to load resource|ERR_INTERNET_DISCONNECTED|net::ERR_FAILED/.test(
            text,
          )
        ) {
          consoleErrors.push(text);
        }
      }
    });
    page.on('pageerror', (err) => pageErrors.push(err?.message || String(err)));
    cdp.on('Network.requestWillBeSent', (ev) => {
      reqs.set(ev.requestId, { url: ev.request.url });
    });
    cdp.on('Network.responseReceived', (ev) => {
      if (
        ev.response.url.startsWith(baseUrl) &&
        ev.response.fromServiceWorker
      ) {
        fromServiceWorkerCount += 1;
      }
      if (
        ev.response.status >= 400 &&
        ev.response.url.startsWith(baseUrl) &&
        !ev.response.url.includes('/api/')
      ) {
        failedLocal.push({ url: ev.response.url, status: ev.response.status });
      }
    });
    cdp.on('Network.loadingFailed', (ev) => {
      const rec = reqs.get(ev.requestId);
      if (
        rec &&
        rec.url.startsWith(baseUrl) &&
        !rec.url.includes('/api/') &&
        !ev.canceled
      ) {
        failedLocal.push({ url: rec.url, error: ev.errorText });
      }
    });
    cdp.on('Network.loadingFinished', (ev) => {
      totalEncodedBytes += ev.encodedDataLength || 0;
    });

    const params = new URLSearchParams(profile.query);
    if (opts.seed) params.set('seed', String(opts.seed));
    const qs = params.toString();
    const navUrl = qs ? `${baseUrl}/?${qs}` : `${baseUrl}/`;
    await page.goto(navUrl, {
      waitUntil: 'domcontentloaded',
      timeout: opts.timeoutMs,
    });

    let coverDismissed = 0;
    try {
      await page.waitForFunction(
        () => {
          const b = window.__gevBench;
          const el = document.getElementById('loading-screen');
          const hidden =
            !el ||
            el.classList.contains('hidden') ||
            getComputedStyle(el).display === 'none' ||
            parseFloat(getComputedStyle(el).opacity) < 0.1;
          return (
            hidden && b && b.firstCanvasMs !== null && b.gpuDrawFrames >= 1
          );
        },
        { timeout: opts.timeoutMs, polling: 40 },
      );
      coverDismissed = 1;
    } catch {
      coverDismissed = 0;
    }

    await new Promise((r) => setTimeout(r, 450));
    let visual;
    for (let shot = 0; shot < 5; shot += 1) {
      const { data: shotB64 } = await cdp.send('Page.captureScreenshot', {
        format: 'png',
      });
      visual = await analyzeScreenshotBuffer(Buffer.from(shotB64, 'base64'));
      if (visual.nonBlank || !coverDismissed) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    const perfMetrics = await cdp.send('Performance.getMetrics');
    const jsHeapBytes =
      perfMetrics.metrics.find((m) => m.name === 'JSHeapUsedSize')?.value || 0;
    const jsHeapUsedMb = Number((jsHeapBytes / (1024 * 1024)).toFixed(2));

    const stats = await page.evaluate(async (isOffline) => {
      const b = window.__gevBench || {};
      const longTasks = b.longTasks || [];
      const tbtMs = longTasks.reduce(
        (sum, t) => sum + Math.max(0, t.duration - 50),
        0,
      );
      const views = [...document.querySelectorAll('[data-gev-view]')].filter(
        (v) => v.children.length > 0,
      ).length;
      let humReliefOk = null;
      if (isOffline) {
        try {
          const r = await fetch('/hum-relief/field-lite-manifest.json');
          const j = r.ok ? await r.json() : null;
          humReliefOk = Boolean(r.ok && j?.offlineReady === true);
        } catch {
          humReliefOk = false;
        }
      }
      return {
        fcpMs: b.fcpMs ?? 0,
        firstGlobeFrameMs: b.firstGlobeFrameMs ?? null,
        firstCesiumDrawMs: b.firstCesiumDrawMs ?? null,
        coverHiddenMs: b.coverHiddenMs ?? 0,
        tbtMs,
        mountedViews: views,
        fieldLiteActive: document.documentElement.dataset.fieldLite === '1',
        fieldLiteTier: document.documentElement.dataset.fieldLiteTier ?? null,
        swControlled: Boolean(navigator.serviceWorker?.controller),
        humReliefOk,
      };
    }, profile.offline);

    const compositeMs = Number(
      (
        (stats.fcpMs * 0.15 + stats.coverHiddenMs * 0.3 + stats.tbtMs * 0.15) /
        0.6
      ).toFixed(2),
    );
    return {
      scenario: name,
      fcp_ms: Number((stats.fcpMs || 0).toFixed(2)),
      first_globe_frame_ms: stats.firstGlobeFrameMs,
      first_cesium_draw_ms: stats.firstCesiumDrawMs,
      cover_hidden_ms: Number((stats.coverHiddenMs || 0).toFixed(2)),
      tbt_ms: Number((stats.tbtMs || 0).toFixed(2)),
      composite_ms: compositeMs,
      js_heap_used_mb: jsHeapUsedMb,
      transfer_kb_total: Number((totalEncodedBytes / 1024).toFixed(1)),
      from_sw_count: fromServiceWorkerCount,
      sw_controlled: stats.swControlled,
      field_lite_active: stats.fieldLiteActive,
      field_lite_tier: stats.fieldLiteTier,
      hum_relief_offline_ok: stats.humReliefOk,
      cover_dismissed: coverDismissed,
      canvas_non_blank: visual.nonBlank,
      hud_mounted_views: stats.mountedViews,
      console_errors: consoleErrors.length,
      page_errors: pageErrors.length,
      failed_local_requests: failedLocal.length,
      _consoleErrors: consoleErrors.slice(0, 5),
      _pageErrors: pageErrors.slice(0, 5),
      _failedLocal: failedLocal.slice(0, 5),
    };
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tilePngBase64 = await getSyntheticTilePngBase64();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const preview = startPreviewServer(opts.repoRoot, port);
  await waitForServer(baseUrl, 20_000);

  const browser = await puppeteer.launch({
    headless: 'new',
    protocolTimeout: 180_000,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--disable-dev-shm-usage',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1440,900',
    ],
  });
  try {
    const scenarios = [];
    for (const sc of opts.scenarios) {
      const r = await runScenario(browser, baseUrl, sc, opts, tilePngBase64);
      scenarios.push(r);
      if (opts.verbose) {
        console.error(
          `[${sc}] FCP=${r.fcp_ms}ms Draw=${r.first_cesium_draw_ms}ms Cover=${r.cover_hidden_ms}ms ` +
            `TBT=${r.tbt_ms}ms Heap=${r.js_heap_used_mb}MB SW=${r.from_sw_count} FL=${r.field_lite_active} ` +
            `blank=${r.canvas_non_blank} err=${r.console_errors}/${r.page_errors}/${r.failed_local_requests}`,
        );
      }
    }
    console.log(JSON.stringify({ ok: true, scenarios }));
  } finally {
    await browser.close().catch(() => {});
    await preview.stop();
  }
}

main().catch((err) => {
  console.log(
    JSON.stringify({ ok: false, error: err?.message || String(err) }),
  );
  process.exit(1);
});
