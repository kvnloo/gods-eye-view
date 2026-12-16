#!/usr/bin/env node
/**
 * Active smoke checks for the champion stack: `?humRelief=1`, `?synergy=1` and
 * the JEV shadow router flags (`?jevShadow=1&rippleBridge=1`), each in a fresh
 * Chromium page against a real `vite preview` of `dist/`.
 *
 * A check passes only when its page produced zero console errors, zero page
 * errors and zero failed local requests, and its feature's own marker is
 * present (humRelief badge, synergy desk, globe boot with the JEV flags).
 *
 * `boot` (no flag) runs first as the control: a page that fails here is a
 * renderer problem, not a flag problem. Each page also records WebGL context
 * loss, since a lost context shows up as an unreadable shader compile log.
 *
 * Usage: node octave_work/champion_smoke.mjs [--repo-root DIR] [--out FILE]
 * Env: GEV_BENCH_ANGLE / GEV_BENCH_EXTRA_CHROME_ARGS as for bench_gev.mjs.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { warmUpGpu } from './gpu_warmup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let repoRoot = path.resolve(here, '..');
let out = null;
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--repo-root') repoRoot = path.resolve(process.argv[++i]);
  else if (process.argv[i] === '--out') out = path.resolve(process.argv[++i]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });

const CHECKS = [
  {
    name: 'boot',
    query: '',
    marker: () => !!window.__godsEyeView?.viewer,
    detail: () => ({ viewer: !!window.__godsEyeView?.viewer }),
  },
  {
    name: 'humRelief',
    query: '?humRelief=1',
    marker: () => !!document.getElementById('gev-hum-relief-provenance-badge'),
    detail: () => document.getElementById('gev-hum-relief-provenance-badge')?.textContent ?? null,
  },
  {
    name: 'synergy',
    query: '?synergy=1',
    marker: () => !!document.querySelector('aside.synergy'),
    detail: () => document.querySelector('aside.synergy')?.getAttribute('data-ready') ?? null,
  },
  {
    // The router needs private weights; without a model base URL it must stay
    // dormant without an error. Flags are accepted, the globe still boots.
    name: 'jevShadow',
    query: '?jevShadow=1&rippleBridge=1',
    marker: () => !!window.__godsEyeView?.viewer,
    detail: () => ({ viewer: !!window.__godsEyeView?.viewer }),
  },
];

const preview = spawn(
  path.join(repoRoot, 'node_modules', '.bin', 'vite'),
  ['preview', '--host', '127.0.0.1', '--port', String(await freePort()), '--strictPort'],
  { cwd: repoRoot, env: { ...process.env, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let log = '';
preview.stdout.on('data', (d) => (log += d));
preview.stderr.on('data', (d) => (log += d));
const base = await (async () => {
  for (let i = 0; i < 100; i += 1) {
    const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(log);
    if (m) return `http://127.0.0.1:${m[1]}`;
    await sleep(200);
  }
  throw new Error(`preview did not start: ${log}`);
})();

const angle = process.env.GEV_BENCH_ANGLE || 'swiftshader';
const browser = await puppeteer.launch({
  headless: 'new',
  protocolTimeout: 120_000,
  args: [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--use-gl=angle',
    `--use-angle=${angle}`,
    ...(angle !== 'swiftshader' ? ['--enable-gpu', '--ignore-gpu-blocklist'] : []),
    ...(process.env.GEV_BENCH_EXTRA_CHROME_ARGS || '').split(/\s+/).filter(Boolean),
    '--disable-dev-shm-usage',
    '--window-size=1440,900',
  ],
});

const warmup = await warmUpGpu(browser);
const results = [];
try {
  for (const check of CHECKS) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    const consoleErrors = [];
    const pageErrors = [];
    const failed = [];
    // The bare preview server has no backend: /api/ misses are expected, as in bench_gev.mjs.
    const isApi = (u) => String(u ?? '').includes('/api/');
    page.on('console', (m) => m.type() === 'error' && !isApi(m.location()?.url) && consoleErrors.push(m.text()));
    page.on('pageerror', (e) => pageErrors.push(String(e?.message ?? e)));
    page.on('requestfailed', (r) => r.url().startsWith(base) && !isApi(r.url()) && failed.push(r.url()));
    page.on('response', (r) => r.url().startsWith(base) && !isApi(r.url()) && r.status() >= 400 && failed.push(`${r.status()} ${r.url()}`));
    await page.evaluateOnNewDocument(() => {
      window.__ctxLost = 0;
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        const gl = get.call(this, type, ...rest);
        if (gl && !this.__ctxWatched && /webgl/.test(String(type))) {
          this.__ctxWatched = true;
          this.addEventListener('webglcontextlost', () => (window.__ctxLost += 1));
        }
        return gl;
      };
    });
    let ctxLost = 0;
    let markerSeen = false;
    let detail = null;
    let error = null;
    try {
      await page.goto(`${base}/${check.query}`, { waitUntil: 'load', timeout: 60_000 });
      await page.waitForFunction(check.marker, { timeout: 60_000, polling: 250 });
      markerSeen = true;
      detail = await page.evaluate(check.detail);
      // Let deferred work (lens fetch, deck load, worker spawn) run before judging errors.
      await sleep(4_000);
      ctxLost = await page.evaluate(() => window.__ctxLost ?? 0).catch(() => -1);
    } catch (e) {
      error = String(e?.message ?? e);
    }
    results.push({
      name: check.name,
      query: check.query,
      marker_seen: markerSeen,
      detail,
      webgl_context_lost: ctxLost,
      console_errors: consoleErrors,
      page_errors: pageErrors,
      failed_local_requests: failed,
      error,
      passed: markerSeen && ctxLost === 0 && !consoleErrors.length && !pageErrors.length && !failed.length && !error,
    });
    await page.close();
  }
} finally {
  await browser.close();
  preview.kill('SIGTERM');
}
const report = { ok: results.every((r) => r.passed), gpu_warmup: warmup, checks: results };
if (out) fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
process.exit(report.ok ? 0 : 1);
