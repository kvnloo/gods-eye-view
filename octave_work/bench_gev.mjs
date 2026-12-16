#!/usr/bin/env node
/**
 * Deterministic Chromium CDP benchmark & guard evaluator for God's Eye View.
 *
 * Runs against a real `vite preview` production server serving `dist/` (or an
 * explicit --url), measures cold/warm/4G/mobile boot waterfalls, JS/CSS/Cesium
 * wire transfer bytes, FCP, First Globe Frame (verified via real compositor
 * screenshot pixels), Loading Cover dismissal, TBT, Long Tasks, interactive
 * camera orbit frame times (p50/p95/p99), idle GPU draw spin, JS heap, DOM
 * count, and strict functional/visual parity guards.
 *
 * Emits a single JSON object on the last stdout line (Octave CommandTargetAdapter
 * contract) plus optional human summary on stderr.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import sharp from 'sharp';
import { warmUpGpu } from './gpu_warmup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    repoRoot: REPO_ROOT,
    url: null,
    scenarios: ['desktop_local', 'desktop_4g', 'mobile_4g', 'desktop_warm'],
    seed: 0,
    screenshotDir: null,
    timeoutMs: 45_000,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo-root') opts.repoRoot = path.resolve(argv[++i]);
    else if (a === '--url') opts.url = argv[++i];
    else if (a === '--scenarios') opts.scenarios = argv[++i].split(',').filter(Boolean);
    else if (a === '--seed') opts.seed = Number(argv[++i]) || 0;
    else if (a === '--screenshot-dir') opts.screenshotDir = path.resolve(argv[++i]);
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]) || 45_000;
    else if (a === '--verbose') opts.verbose = true;
  }
  return opts;
}

function findChromeExecutable() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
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
  throw new Error(`Preview server did not become ready at ${url} within ${timeoutMs}ms`);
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
  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString();
  });
  return {
    child,
    getStderr: () => stderrBuf,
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

// Generate a valid 256x256 synthetic Earth imagery PNG once for deterministic offline tiles.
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
  '/* synthetic font css for deterministic offline timing */\nbody { --gev-font-loaded: 1; }\n',
).toString('base64');

const SCENARIO_PROFILES = {
  desktop_local: {
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
    network: null, // unthrottled localhost
    cpuRate: 1,
    warm: false,
    measureOrbit: true,
    measureIdle: true,
  },
  desktop_4g: {
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
    // Fast 4G / typical broadband-with-RTT: 12 Mbps down, 3 Mbps up, 40ms RTT
    network: {
      offline: false,
      latency: 40,
      downloadThroughput: (12 * 1024 * 1024) / 8,
      uploadThroughput: (3 * 1024 * 1024) / 8,
    },
    cpuRate: 1,
    warm: false,
    measureOrbit: false,
    measureIdle: false,
  },
  mobile_4g: {
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    // Realistic Mobile 4G: 5 Mbps down, 1.5 Mbps up, 70ms RTT + 2x CPU throttle
    network: {
      offline: false,
      latency: 70,
      downloadThroughput: (5 * 1024 * 1024) / 8,
      uploadThroughput: (1.5 * 1024 * 1024) / 8,
    },
    cpuRate: 2,
    warm: false,
    measureOrbit: false,
    measureIdle: false,
  },
  desktop_warm: {
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
    network: {
      offline: false,
      latency: 40,
      downloadThroughput: (12 * 1024 * 1024) / 8,
      uploadThroughput: (3 * 1024 * 1024) / 8,
    },
    cpuRate: 1,
    warm: true,
    measureOrbit: false,
    measureIdle: false,
  },
};

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function analyzeScreenshotBuffer(pngBuf) {
  const { data, info } = await sharp(pngBuf)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  // Inspect central 60% region where the globe renders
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
  const variance = count ? Math.max(0, sumLumSq / count - meanLum * meanLum) : 0;
  const stdLum = Math.sqrt(variance);
  const nonDarkRatio = count ? nonDark / count : 0;
  // A rendered globe scene has real luminance variance and multiple color buckets
  const nonBlank = nonDarkRatio > 0.05 && stdLum > 4.0 && buckets.size >= 8 ? 1 : 0;
  return {
    nonBlank,
    nonDarkRatio: Number(nonDarkRatio.toFixed(4)),
    meanLum: Number(meanLum.toFixed(2)),
    stdLum: Number(stdLum.toFixed(2)),
    colorBuckets: buckets.size,
  };
}

async function installExternalInterceptor(cdp, originHost, tilePngBase64) {
  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: 'https://*', requestStage: 'Request' },
      { urlPattern: 'http://*', requestStage: 'Request' },
    ],
  });
  cdp.on('Fetch.requestPaused', async (ev) => {
    const url = ev.request.url;
    try {
      const parsed = new URL(url);
      // Let all local preview server traffic pass through untouched!
      if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId });
        return;
      }
      // Deterministic external stubs so internet variance never corrupts ABBA pairs
      if (parsed.hostname.includes('fonts.googleapis.com')) {
        // Real Google Fonts CSS incurs TLS + RTT (~60ms); faithfully preserve blocking penalty
        await new Promise((r) => setTimeout(r, 60));
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'text/css; charset=utf-8' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Cache-Control', value: 'public, max-age=3600' },
          ],
          body: SYNTHETIC_FONT_CSS,
        });
        return;
      }
      if (
        parsed.hostname.includes('arcgisonline.com') ||
        parsed.hostname.includes('openstreetmap.org') ||
        parsed.hostname.includes('tile.') ||
        /\.(png|jpg|jpeg|webp)(\?|$)/i.test(parsed.pathname)
      ) {
        await new Promise((r) => setTimeout(r, 15));
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'image/png' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Cache-Control', value: 'public, max-age=86400' },
          ],
          body: tilePngBase64,
        });
        return;
      }
      // Esri MapServer metadata JSON or other external API
      if (parsed.pathname.includes('MapServer') && parsed.search.includes('f=json')) {
        const body = Buffer.from(
          JSON.stringify({
            currentVersion: 11.1,
            tileInfo: {
              rows: 256,
              cols: 256,
              lods: Array.from({ length: 19 }, (_, level) => ({
                level,
                resolution: 156543.033928 / 2 ** level,
                scale: 591657527.591555 / 2 ** level,
              })),
            },
            fullExtent: { xmin: -20037508.34, ymin: -20037508.34, xmax: 20037508.34, ymax: 20037508.34 },
            spatialReference: { wkid: 102100, latestWkid: 3857 },
          }),
        ).toString('base64');
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          body,
        });
        return;
      }
      // Any other external endpoint -> fast 204/empty JSON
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
        // page closed
      }
    }
  });
}

async function runSingleScenario(browser, baseUrl, scenarioName, opts, tilePngBase64) {
  const profile = SCENARIO_PROFILES[scenarioName];
  if (!profile) throw new Error(`Unknown scenario: ${scenarioName}`);

  // Fresh incognito context per scenario ensures zero cache leakage across scenarios
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const cdp = await page.createCDPSession();

  try {
    await page.setViewport(profile.viewport);
    await cdp.send('Network.enable');
    await cdp.send('Performance.enable');
    await installExternalInterceptor(cdp, baseUrl, tilePngBase64);

    // If warm reload, prime cache first with a full load (unthrottled)
    if (profile.warm) {
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
      await page.goto(baseUrl, { waitUntil: 'load', timeout: opts.timeoutMs });
      await page.waitForFunction(
        () => {
          const el = document.getElementById('loading-screen');
          return el && (el.classList.contains('hidden') || parseFloat(getComputedStyle(el).opacity) < 0.15);
        },
        { timeout: opts.timeoutMs },
      ).catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
    }

    // Instrument page before navigation for Long Tasks, FCP, Canvas creation, Cover dismissal, GPU draw count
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
      // Observe FCP
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.name === 'first-contentful-paint' && window.__gevBench.fcpMs === null) {
              window.__gevBench.fcpMs = e.startTime;
            }
          }
        }).observe({ type: 'paint', buffered: true });
      } catch {
        // ignore
      }
      // Observe Long Tasks (>50ms)
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            window.__gevBench.longTasks.push({ start: e.startTime, duration: e.duration });
          }
        }).observe({ type: 'longtask', buffered: true });
      } catch {
        // ignore
      }
      // The DOM canvas can exist while the default framebuffer is still
      // black. Sample the actual preserved drawing buffer after a draw.
      const isGlobeCanvas = (gl) => gl.canvas.closest?.('#startup-globe-host, #cesiumContainer');
      const trackedCanvases = new WeakSet();
      const thumbnail = document.createElement('canvas');
      thumbnail.width = thumbnail.height = 12;
      const pixels = thumbnail.getContext('2d', { willReadFrequently: true });
      const measureGlobeFrame = (canvas) => {
        trackedCanvases.delete(canvas);
        if (!canvas.isConnected || !canvas.width || !canvas.height || !pixels) return;

        // Copy once per sampled frame. Many GPU readbacks in a single frame
        // stall SwiftShader and move the very paint we are trying to measure.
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
        if (lit >= 8 && brightest - darkest >= 12) {
          const now = performance.now();
          window.__gevBench.firstGlobeFrameMs ??= now;
        }
      };
      const watchGlobeDraw = (gl) => {
        if (trackedCanvases.has(gl.canvas) || !isGlobeCanvas(gl)) return;
        const b = window.__gevBench;
        if (gl.canvas.closest('.cesium-widget')) {
          b.firstCesiumDrawMs ??= performance.now();
        }
        if (b.firstGlobeFrameMs === null) {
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
        if (!Ctor || !Ctor.prototype) continue;
        const origDrawElements = Ctor.prototype.drawElements;
        if (origDrawElements) {
          Ctor.prototype.drawElements = function (...args) {
            const result = origDrawElements.apply(this, args);
            bumpGpu(this);
            return result;
          };
        }
        const origDrawArrays = Ctor.prototype.drawArrays;
        if (origDrawArrays) {
          Ctor.prototype.drawArrays = function (...args) {
            const result = origDrawArrays.apply(this, args);
            bumpGpu(this);
            return result;
          };
        }
      }
      // Poll for first non-zero WebGL canvas + loading cover dismissal inside rAF
      let sawEl = false;
      const watch = () => {
        const b = window.__gevBench;
        if (b.firstCanvasMs === null) {
          const c = document.querySelector('canvas');
          if (c && c.width > 0 && c.height > 0) b.firstCanvasMs = performance.now();
        }
        if (b.coverHiddenMs === null) {
          const el = document.getElementById('loading-screen');
          if (el) sawEl = true;
          if (sawEl && (!el || el.classList.contains('hidden') || getComputedStyle(el).display === 'none' || parseFloat(getComputedStyle(el).opacity) < 0.1)) {
            b.coverHiddenMs = performance.now();
          }
        }
        if (b.firstCanvasMs === null || b.coverHiddenMs === null) {
          requestAnimationFrame(watch);
        }
      };
      requestAnimationFrame(watch);
    });

    // Apply cache + network + CPU throttling right before the measured navigation
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: !profile.warm });
    if (profile.network) {
      await cdp.send('Network.emulateNetworkConditions', profile.network);
    }
    if (profile.cpuRate > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpuRate });
    }

    const consoleErrors = [];
    const pageErrors = [];
    const requests = new Map();
    const failedLocalRequests = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // Ignore keyless provider 404/503 network logs for optional API endpoints
        if (!/\/api\/|Failed to load resource/.test(text)) {
          consoleErrors.push(text);
        }
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err?.message || String(err));
    });

    cdp.on('Network.requestWillBeSent', (ev) => {
      requests.set(ev.requestId, {
        url: ev.request.url,
        type: ev.type || 'Other',
        startTime: ev.timestamp,
        encodedBytes: 0,
        status: 0,
        fromCache: false,
        contentEncoding: '',
        cacheControl: '',
      });
    });
    cdp.on('Network.responseReceived', (ev) => {
      const rec = requests.get(ev.requestId);
      if (!rec) return;
      rec.status = ev.response.status;
      rec.fromCache = Boolean(ev.response.fromDiskCache || ev.response.fromPrefetchCache);
      const headers = ev.response.headers || {};
      for (const [k, v] of Object.entries(headers)) {
        const lk = k.toLowerCase();
        if (lk === 'content-encoding') rec.contentEncoding = String(v);
        if (lk === 'cache-control') rec.cacheControl = String(v);
      }
      if (
        rec.status >= 400 &&
        rec.url.startsWith(baseUrl) &&
        !rec.url.includes('/api/')
      ) {
        failedLocalRequests.push({ url: rec.url, status: rec.status });
      }
    });
    cdp.on('Network.loadingFailed', (ev) => {
      const rec = requests.get(ev.requestId);
      if (
        rec &&
        rec.url.startsWith(baseUrl) &&
        !rec.url.includes('/api/') &&
        !ev.canceled
      ) {
        failedLocalRequests.push({ url: rec.url, error: ev.errorText });
      }
    });
    cdp.on('Network.loadingFinished', (ev) => {
      const rec = requests.get(ev.requestId);
      if (rec) {
        rec.encodedBytes = ev.encodedDataLength || 0;
        rec.endTime = ev.timestamp;
      }
    });

    const navUrl = opts.seed ? `${baseUrl}/?seed=${opts.seed}` : `${baseUrl}/`;
    const navStartWall = performance.now();
    await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs });

    // Wait for loading cover dismissal AND first GPU draw frame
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
          return hidden && b && b.firstCanvasMs !== null && b.gpuDrawFrames >= 1;
        },
        { timeout: opts.timeoutMs, polling: 40 },
      );
      coverDismissed = 1;
    } catch {
      coverDismissed = 0;
    }

    // Wait briefly for compositor to finish the fade transition & paint the globe
    await new Promise((r) => setTimeout(r, 450));
    const firstGlobeApproxMs = performance.now() - navStartWall;

    // A submitted WebGL draw can be a clear while the keyless map settles.
    // Allow the live globe a few frames to meet the same non-blank guard.
    let shotBuf;
    let visual;
    for (let shot = 0; shot < 5; shot += 1) {
      const { data: shotB64 } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      shotBuf = Buffer.from(shotB64, 'base64');
      visual = await analyzeScreenshotBuffer(shotBuf);
      if (visual.nonBlank || !coverDismissed) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (opts.screenshotDir) {
      fs.mkdirSync(opts.screenshotDir, { recursive: true });
      fs.writeFileSync(path.join(opts.screenshotDir, `${scenarioName}.png`), shotBuf);
    }

    // Collect browser navigation + paint + longtask + DOM + HUD state
    const pageStats = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const resources = performance.getEntriesByType('resource');
      const renderBlocking = resources.filter((r) => r.renderBlockingStatus === 'blocking').length;
      const b = window.__gevBench || {};
      const longTasks = b.longTasks || [];
      const tbt = longTasks.reduce((sum, t) => sum + Math.max(0, t.duration - 50), 0);
      const maxLongTask = longTasks.reduce((m, t) => Math.max(m, t.duration), 0);
      const views = [...document.querySelectorAll('[data-gev-view]')];
      const mountedViewNames = views
        .filter((v) => v.children.length > 0)
        .map((v) => v.dataset.gevView);
      const mountedViews = mountedViewNames.length;
      const canvas = document.querySelector('canvas');
      const hasInteractiveHud = Boolean(
        document.querySelector('input, button, [role="button"], .command-dock, .omnibar'),
      );
      return {
        ttfbMs: nav ? nav.responseStart - nav.requestStart : 0,
        domInteractiveMs: nav ? nav.domInteractive : 0,
        domContentLoadedMs: nav ? nav.domContentLoadedEventEnd : 0,
        loadEventMs: nav ? nav.loadEventEnd : 0,
        fcpMs: b.fcpMs ?? (nav ? nav.domContentLoadedEventEnd : 0),
        firstCanvasMs: b.firstCanvasMs ?? 0,
        firstGlobeFrameMs: b.firstGlobeFrameMs ?? null,
        firstCesiumDrawMs: b.firstCesiumDrawMs ?? null,
        coverHiddenMs: b.coverHiddenMs ?? 0,
        gpuDrawFramesAtBoot: b.gpuDrawFrames ?? 0,
        tbtMs: tbt,
        longTaskCount: longTasks.length,
        maxLongTaskMs: maxLongTask,
        renderBlockingCount: renderBlocking,
        domNodeCount: document.getElementsByTagName('*').length,
        totalViews: views.length,
        mountedViews,
        mountedViewNames,
        canvasWidth: canvas ? canvas.width : 0,
        canvasHeight: canvas ? canvas.height : 0,
        hasInteractiveHud: hasInteractiveHud ? 1 : 0,
      };
    });

    // Optional runtime orbit & idle spin benchmarks (on desktop_local)
    let orbitMetrics = { orbitFrameP50Ms: 0, orbitFrameP95Ms: 0, orbitFrameP99Ms: 0, orbitFps: 0, orbitJankCount: 0 };
    let idleMetrics = { idleGpuFps: 0, idleRafCount: 0 };

    if (profile.measureOrbit && coverDismissed) {
      // Measure frame deltas while performing deterministic synthetic orbit drags on the globe canvas
      const startOrbitPromise = page.evaluate(() => {
        return new Promise((resolve) => {
          const deltas = [];
          let last = performance.now();
          const endAt = last + 1800;
          function tick(now) {
            deltas.push(now - last);
            last = now;
            if (now < endAt) requestAnimationFrame(tick);
            else resolve(deltas.slice(1));
          }
          requestAnimationFrame(tick);
        });
      });

      const cx = profile.viewport.width / 2;
      const cy = profile.viewport.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      for (let step = 1; step <= 24; step += 1) {
        await page.mouse.move(cx + step * 10, cy - Math.sin(step * 0.25) * 40, { steps: 1 });
        await new Promise((r) => setTimeout(r, 45));
      }
      await page.mouse.up();
      await page.mouse.wheel({ deltaY: -240 });
      await new Promise((r) => setTimeout(r, 250));
      await page.mouse.wheel({ deltaY: 180 });

      const deltas = await startOrbitPromise;
      const p50 = percentile(deltas, 50);
      const p95 = percentile(deltas, 95);
      const p99 = percentile(deltas, 99);
      const meanDelta = deltas.length ? deltas.reduce((s, d) => s + d, 0) / deltas.length : 0;
      orbitMetrics = {
        orbitFrameP50Ms: Number(p50.toFixed(2)),
        orbitFrameP95Ms: Number(p95.toFixed(2)),
        orbitFrameP99Ms: Number(p99.toFixed(2)),
        orbitFps: meanDelta > 0 ? Number((1000 / meanDelta).toFixed(1)) : 0,
        orbitJankCount: deltas.filter((d) => d > 33.4).length,
      };
    }

    if (profile.measureIdle && coverDismissed) {
      // Let camera inertia settle for 800ms, then measure idle GPU draw frames over 1500ms
      await new Promise((r) => setTimeout(r, 800));
      const beforeGpu = await page.evaluate(() => window.__gevBench.gpuDrawFrames);
      await new Promise((r) => setTimeout(r, 1500));
      const afterGpu = await page.evaluate(() => window.__gevBench.gpuDrawFrames);
      idleMetrics = {
        idleGpuFps: Number(((afterGpu - beforeGpu) / 1.5).toFixed(2)),
      };
    }

    // Heap metrics via CDP Performance.getMetrics
    const perfResp = await cdp.send('Performance.getMetrics');
    const perfMap = Object.fromEntries(perfResp.metrics.map((m) => [m.name, m.value]));
    const jsHeapUsedMb = Number(((perfMap.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2));

    // Summarize network transfer bytes
    let transferTotal = 0;
    let transferJs = 0;
    let transferCss = 0;
    let transferCesium = 0;
    let transferFont = 0;
    let cacheHits = 0;
    let compressedLocalCount = 0;
    let localRequestsCount = 0;
    const largestResources = [];

    for (const rec of requests.values()) {
      const isLocal = rec.url.startsWith(baseUrl);
      if (isLocal) {
        localRequestsCount += 1;
        if (rec.contentEncoding) compressedLocalCount += 1;
      }
      if (rec.fromCache) cacheHits += 1;
      const bytes = rec.fromCache ? 0 : rec.encodedBytes;
      transferTotal += bytes;
      if (/\/cesium\//i.test(rec.url)) transferCesium += bytes;
      else if (rec.type === 'Script' || /\.m?js(\?|$)/i.test(rec.url)) transferJs += bytes;
      else if (rec.type === 'Stylesheet' || /\.css(\?|$)/i.test(rec.url)) transferCss += bytes;
      else if (rec.type === 'Font' || /fonts\.g/i.test(rec.url)) transferFont += bytes;
      largestResources.push({
        url: rec.url.replace(baseUrl, ''),
        type: rec.type,
        bytes,
        fromCache: rec.fromCache,
        encoding: rec.contentEncoding || 'none',
        cacheControl: rec.cacheControl || '',
      });
    }
    largestResources.sort((a, b) => b.bytes - a.bytes);

    // Effective interactive time: coverHiddenMs (or fallback to wall time if cover didn't hide)
    const effectiveCoverMs = coverDismissed
      ? pageStats.coverHiddenMs || firstGlobeApproxMs
      : opts.timeoutMs;
    const effectiveGlobeMs = pageStats.firstCanvasMs || firstGlobeApproxMs;

    return {
      scenario: scenarioName,
      ttfb_ms: Number(pageStats.ttfbMs.toFixed(1)),
      fcp_ms: Number(pageStats.fcpMs.toFixed(1)),
      dom_interactive_ms: Number(pageStats.domInteractiveMs.toFixed(1)),
      dom_content_loaded_ms: Number(pageStats.domContentLoadedMs.toFixed(1)),
      load_event_ms: Number(pageStats.loadEventMs.toFixed(1)),
      first_canvas_ms: Number(effectiveGlobeMs.toFixed(1)),
      first_globe_frame_ms: pageStats.firstGlobeFrameMs,
      first_cesium_draw_ms: pageStats.firstCesiumDrawMs,
      cover_hidden_ms: Number(effectiveCoverMs.toFixed(1)),
      tbt_ms: Number(pageStats.tbtMs.toFixed(1)),
      long_task_count: pageStats.longTaskCount,
      max_long_task_ms: Number(pageStats.maxLongTaskMs.toFixed(1)),
      render_blocking_count: pageStats.renderBlockingCount,
      transfer_kb_total: Number((transferTotal / 1024).toFixed(1)),
      transfer_kb_js: Number((transferJs / 1024).toFixed(1)),
      transfer_kb_cesium: Number((transferCesium / 1024).toFixed(1)),
      transfer_kb_css: Number((transferCss / 1024).toFixed(1)),
      transfer_kb_font: Number((transferFont / 1024).toFixed(1)),
      request_count: requests.size,
      local_request_count: localRequestsCount,
      cache_hit_count: cacheHits,
      compressed_local_count: compressedLocalCount,
      js_heap_used_mb: jsHeapUsedMb,
      dom_node_count: pageStats.domNodeCount,
      orbit_frame_p50_ms: orbitMetrics.orbitFrameP50Ms,
      orbit_frame_p95_ms: orbitMetrics.orbitFrameP95Ms,
      orbit_frame_p99_ms: orbitMetrics.orbitFrameP99Ms,
      orbit_fps: orbitMetrics.orbitFps,
      orbit_jank_count: orbitMetrics.orbitJankCount,
      idle_gpu_fps: idleMetrics.idleGpuFps,
      // Hard guard signals
      console_errors: consoleErrors.length,
      page_errors: pageErrors.length,
      failed_local_requests: failedLocalRequests.length,
      canvas_non_blank: visual.nonBlank,
      canvas_std_lum: visual.stdLum,
      canvas_color_buckets: visual.colorBuckets,
      hud_mounted_views: pageStats.mountedViews,
      hud_mounted_view_names: pageStats.mountedViewNames,
      hud_interactive_ok: pageStats.hasInteractiveHud,
      cover_dismissed: coverDismissed,
      // Diagnostics
      _consoleErrors: consoleErrors.slice(0, 5),
      _pageErrors: pageErrors.slice(0, 5),
      _failedLocal: failedLocalRequests.slice(0, 5),
      _topResources: largestResources.slice(0, 10),
    };
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const chromeExecutable = findChromeExecutable();
  const tilePngBase64 = await getSyntheticTilePngBase64();

  let preview = null;
  let baseUrl = opts.url;
  if (!baseUrl) {
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    preview = startPreviewServer(opts.repoRoot, port);
    await waitForServer(baseUrl, 20_000);
  }

  const angleBackend = process.env.GEV_BENCH_ANGLE || 'swiftshader';
  const gpuArgs =
    angleBackend !== 'swiftshader'
      ? [
          '--enable-gpu',
          '--ignore-gpu-blocklist',
          ...(angleBackend === 'vulkan' ? ['--enable-features=Vulkan'] : []),
        ]
      : [];
  const extraChromeArgs = (process.env.GEV_BENCH_EXTRA_CHROME_ARGS || '')
    .split(/\s+/)
    .filter(Boolean);

  const browser = await puppeteer.launch({
    headless: 'new',
    protocolTimeout: 180_000,
    ...(chromeExecutable ? { executablePath: chromeExecutable } : {}),
    args: [
      ...(process.platform === 'darwin' && process.env.GEV_BENCH_NO_SANDBOX !== '1' ? [] : ['--no-sandbox', '--disable-setuid-sandbox']),
      '--use-gl=angle',
      `--use-angle=${angleBackend}`,
      ...gpuArgs,
      ...extraChromeArgs,
      '--disable-dev-shm-usage',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1440,900',
    ],
  });
  if (opts.verbose) console.error(JSON.stringify({ gpu_warmup: await warmUpGpu(browser) }));
  else await warmUpGpu(browser);

  try {
    const results = [];
    for (const sc of opts.scenarios) {
      const r = await runSingleScenario(browser, baseUrl, sc, opts, tilePngBase64);
      results.push(r);
      if (opts.verbose) {
        console.error(
          `[${sc}] FCP=${r.fcp_ms}ms Canvas=${r.first_canvas_ms}ms Cover=${r.cover_hidden_ms}ms ` +
            `TBT=${r.tbt_ms}ms Xfer=${r.transfer_kb_total}KB (JS=${r.transfer_kb_js}KB Cesium=${r.transfer_kb_cesium}KB CSS=${r.transfer_kb_css}KB) ` +
            `Heap=${r.js_heap_used_mb}MB OrbitP95=${r.orbit_frame_p95_ms}ms IdleFPS=${r.idle_gpu_fps} ` +
            `Guards: blank=${r.canvas_non_blank} err=${r.console_errors}/${r.page_errors} views=${r.hud_mounted_views}`,
        );
      }
    }
    // Aggregate composite score (lower is better, ms-equivalent)
    const byName = Object.fromEntries(results.map((r) => [r.scenario, r]));
    const dl = byName.desktop_local;
    const d4 = byName.desktop_4g;
    const m4 = byName.mobile_4g;
    const dw = byName.desktop_warm;

    // Weighted holistic app-performance objective (lower is better):
    // Emphasizes real-world 4G desktop + mobile cold load (FCP + cover_hidden + TBT),
    // warm reload speed, CPU/parse boot, and runtime frame smoothness + idle efficiency.
    let composite = 0;
    let weightSum = 0;
    const addTerm = (val, w) => {
      composite += val * w;
      weightSum += w;
    };
    if (d4) {
      addTerm(d4.fcp_ms, 0.2);
      addTerm(d4.cover_hidden_ms, 0.35);
      addTerm(d4.tbt_ms, 0.15);
    }
    if (m4) {
      addTerm(m4.fcp_ms, 0.15);
      addTerm(m4.cover_hidden_ms, 0.3);
      addTerm(m4.tbt_ms, 0.15);
    }
    if (dl) {
      addTerm(dl.cover_hidden_ms, 0.15);
      addTerm(dl.tbt_ms, 0.1);
      addTerm(dl.orbit_frame_p95_ms * 15, 0.1);
      addTerm(dl.idle_gpu_fps * 30, 0.05);
    }
    if (dw) {
      addTerm(dw.cover_hidden_ms, 0.15);
    }
    const compositeScore = weightSum > 0 ? Number((composite / weightSum).toFixed(2)) : 0;

    const output = {
      ok: true,
      seed: opts.seed,
      composite_ms: compositeScore,
      scenarios: results,
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } finally {
    await browser.close().catch(() => {});
    if (preview) await preview.stop();
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`);
  process.exit(1);
});
