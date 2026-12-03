// Dream-loop app capture rig: render a candidate BUILD of the real GEV app at exact views1000 view ids.
// Derived from views1000/capture.mjs (GEV-D1a/D1b reference rig): same viewport, same canvas-only CSS, same
// camera code (setView), same tile-complete wait (waitTiles: 3 stable polls, all tilesets loaded, 0 pending,
// 0 processing) and the same OSM idle wait. The block between BEGIN/END is copied verbatim from that file;
// capture.test.mjs fails if it drifts. Differences: ground height is the reference capture's recorded value
// (no re-sampling, so the camera is identical), the page loads the candidate's ?preset/?theme, and each view is
// rendered in the requested modes (score / look / clear) with a re-screenshot stability check.
// usage: node rig.mjs <baseUrl> <chromeExe> <batch.json>
//   batch.json: { theme, query, w, h, optics:[...], modes:[...], views:[{ job, ground_m, out:{<mode>: png path} }] }
// Prints one JSON line per view: { id, job, ok, camera, camera_check, tiles, tiles2, osm, nearField, theme, modes:{...} }
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [base, exe, batchFile] = process.argv.slice(2);
const B = JSON.parse(fs.readFileSync(batchFile, 'utf8'));
const W = B.w, H = B.h;
const themeParam = B.themeParam || 'preset';

const browser = await chromium.launch({ executablePath: exe, headless: true,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: W, height: H } });
await page.addInitScript(() => { try { localStorage.setItem('gevStoriesPopSeen', '1'); } catch { /* */ } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 300)));
const url = `${base}/?${themeParam}=${encodeURIComponent(B.theme)}&themeBudget=0&welcome=0&embed=1${B.query || ''}`;
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
await page.waitForFunction(() => window.__gevTheme?.preset && window.__godsEyeView?.viewer, null, { timeout: 120000 });
if ((B.query || '').includes('nearField=1')) await page.waitForFunction(() => !!window.__gevNearField, null, { timeout: 60000 });
await page.waitForTimeout(6000);
for (let i = 0; i < 3; i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(200); }
await page.addStyleTag({ content: `* { visibility: hidden !important; } .cesium-widget, .cesium-widget canvas { visibility: visible !important; }
  .cesium-widget canvas { filter: none !important; }` });

// BEGIN views1000/capture.mjs (verbatim)
const settle = async (ms) => { await page.evaluate(() => window.__godsEyeView.viewer.scene.requestRender()); await page.waitForTimeout(ms); };

const setView = (j, g) => page.evaluate(({ j, g }) => {
  const v = window.__godsEyeView.viewer; const e = v.scene.globe.ellipsoid;
  const J = v.clock.currentTime.constructor;
  v.clock.shouldAnimate = false; v.clock.currentTime = J.fromIso8601(j.time);
  const C = e.cartesianToCartographic(v.camera.position).constructor;
  const target = e.cartographicToCartesian(C.fromDegrees(j.lon, j.lat, g));
  const range = j.agl_m / Math.sin(-j.pitch * Math.PI / 180);
  v.camera.lookAt(target, { heading: j.heading * Math.PI / 180, pitch: j.pitch * Math.PI / 180, range });
  v.camera.lookAtTransform(v.camera.transform.constructor.IDENTITY);
  v.scene.requestRender();
  const c = e.cartesianToCartographic(v.camera.position);
  return { cam_lat: c.latitude * 180 / Math.PI, cam_lon: c.longitude * 180 / Math.PI, cam_h: c.height, range };
}, { j, g });

const loaded = () => page.evaluate(() => {
  const v = window.__godsEyeView.viewer;
  const ts = window.__gevTheme.probe().map((p) => p.tilesLoaded);
  const prims = v.scene.primitives; let pending = 0, processing = 0, visited = 0;
  for (let i = 0; i < prims.length; i++) {
    const p = prims.get(i); const s = p?.statistics ?? p?._statistics;
    if (s && 'numberOfPendingRequests' in s) { pending += s.numberOfPendingRequests; processing += s.numberOfTilesProcessing; visited += s.visited ?? 0; }
  }
  return { tilesets: ts, all: ts.length > 0 && ts.every(Boolean), globe: v.scene.globe.tilesLoaded, pending, processing, visited };
});

async function waitTiles(maxS) {
  const t0 = Date.now(); let st = null, stable = 0, polls = 0;
  while ((Date.now() - t0) / 1000 < maxS) {
    await settle(1000); polls++;
    st = await loaded();
    stable = st.all && st.pending === 0 && st.processing === 0 ? stable + 1 : 0;
    if (stable >= 3) break;
  }
  return { ...st, complete: stable >= 3, wait_s: Math.round((Date.now() - t0) / 100) / 10, polls };
}

async function osmIdle(maxS) {
  const t0 = Date.now(); let m = null;
  while ((Date.now() - t0) / 1000 < maxS) {
    m = await page.evaluate(() => {
      const o = window.__gevTheme.osmMask;
      if (!o) return { none: true, idle: true };
      return { idle: o.idle() || !o.active(), active: o.active(), ...o.state };
    });
    if (m.idle) break;
    await settle(500);
  }
  return m;
}
// END views1000/capture.mjs (verbatim)

const presetOf = () => page.evaluate(() => {
  const p = window.__gevTheme.preset;
  return { name: p?.name ?? null, techniques: [...(p?.techniques ?? [])], order: window.__gevTheme.order, json: JSON.stringify(p) };
});
const original = await presetOf();
const themeInfo = { name: original.name, techniques: original.techniques, preset_sha256: crypto.createHash('sha256').update(original.json).digest('hex'), url };

async function applyMode(mode) {
  // score and look = the build as loaded; clear = the same preset without the optics techniques
  const drop = mode === 'clear' ? (B.optics || ['dof']) : [];
  return page.evaluate(({ json, drop }) => {
    const T = window.__gevTheme; const p = JSON.parse(json);
    p.techniques = p.techniques.filter((t) => !drop.includes(t));
    if (JSON.stringify(T.preset) !== JSON.stringify(p) || drop.length) T.setPreset(p);
    return T.order;
  }, { json: original.json, drop });
}

const nearFieldIdle = () => page.evaluate(() => { const n = window.__gevNearField; return n ? { idle: n.idle(), enabled: n.state.enabled } : null; });

async function frames() {
  await page.evaluate(async () => { const s = window.__godsEyeView.viewer.scene; for (let i = 0; i < 3; i++) { s.requestRender(); await new Promise((r) => requestAnimationFrame(r)); } });
  await page.waitForTimeout(60);
}

// mean absolute difference (0-255) of two PNG screenshots, decoded in the page
const mad = (a, b) => page.evaluate(async ({ a, b }) => {
  const dec = async (s) => { const bm = await createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob());
    const c = new OffscreenCanvas(bm.width, bm.height); const x = c.getContext('2d'); x.drawImage(bm, 0, 0); return x.getImageData(0, 0, bm.width, bm.height).data; };
  const A = await dec(a), Bd = await dec(b); let s = 0, n = 0;
  for (let i = 0; i < A.length; i += 4) { s += Math.abs(A[i] - Bd[i]) + Math.abs(A[i + 1] - Bd[i + 1]) + Math.abs(A[i + 2] - Bd[i + 2]); n += 3; }
  return Math.round((s / n) * 1000) / 1000;
}, { a: a.toString('base64'), b: b.toString('base64') });

const camNow = () => page.evaluate(() => {
  const v = window.__godsEyeView.viewer; const c = v.scene.globe.ellipsoid.cartesianToCartographic(v.camera.position);
  return { cam_lat: c.latitude * 180 / Math.PI, cam_lon: c.longitude * 180 / Math.PI, cam_h: c.height };
});
const pngSize = (buf) => ({ width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });

for (const v of B.views) {
  const job = { ...v.job, ground_m: v.ground_m }; const g = v.ground_m;
  const t0 = Date.now(); const rec = { id: job.id, job, theme: themeInfo, modes: {} };
  try {
    await page.evaluate((t) => window.__gevTheme.setSunTime?.(t), job.time);
    await setView({ ...job, agl_m: Math.max(job.agl_m, 600) }, g);
    await waitTiles(20);
    rec.camera = await setView(job, g);
    rec.tiles = await waitTiles(Number(process.env.MAX_WAIT_S || 120));
    await settle(1500);
    rec.camera_check = await setView(job, g);
    rec.tiles2 = await waitTiles(30);
    for (const mode of B.modes) {
      const m = { order: await applyMode(mode) };
      if (mode === 'clear' || B.modes.indexOf(mode) > 0) { m.tiles = await waitTiles(30); }
      m.osm = await osmIdle(40);
      const t1 = Date.now(); m.nearField = await nearFieldIdle();
      while (m.nearField && !m.nearField.idle && Date.now() - t1 < 60000) { await settle(500); m.nearField = await nearFieldIdle(); }
      await frames();
      m.camera_now = await camNow();  // realized camera at screenshot time (read only; must equal the reference)
      const shot = await page.screenshot();
      await settle(1500); await frames();
      const again = await page.screenshot();
      m.recheck = { mad: shot.equals(again) ? 0 : await mad(shot, again) };
      m.size = pngSize(shot);
      fs.mkdirSync(path.dirname(v.out[mode]), { recursive: true });
      fs.writeFileSync(v.out[mode], shot);
      m.file = v.out[mode];
      m.theme_errors = await page.evaluate(() => window.__gevTheme.errors);
      rec.modes[mode] = m;
    }
    await applyMode('score');
    rec.ok = true;
  } catch (err) { rec.ok = false; rec.error = String(err).slice(0, 400); }
  rec.ms = Date.now() - t0; rec.page_errors = pageErrors.splice(0);
  console.log(JSON.stringify(rec));
}
await browser.close();
