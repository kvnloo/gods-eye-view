import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer from 'puppeteer';
const base = process.argv[2] || 'http://127.0.0.1:5198';
const dest = process.argv[3];
const browser = await puppeteer.launch({
  headless: 'shell',
  defaultViewport: { width: 1440, height: 900 },
  args: [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});
const page = await browser.newPage();
const errors = [];
let requests = 0;
page.on('request', (r) => {
  if (r.url().includes('/kardashev/replay.json')) requests++;
});
page.on('pageerror', (e) => {
  errors.push(String(e));
  console.error(e.message);
});
page.on('console', (m) => {
  if (/kardashev|replay/i.test(m.text())) console.log(m.text().slice(0, 200));
});
const capture = async (name) => {
  if (dest)
    await page.screenshot({
      path: `${dest}/kardashev-${name}.jpg`,
      quality: 89,
    });
};
const click = (action) => page.click(`[data-k-action="${action}"]`);
const seek = (frame) =>
  page.$eval(
    '[data-k-seek]',
    (el, n) => {
      el.value = n;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    },
    frame,
  );
const props = () =>
  page.evaluate(() =>
    Array.from(window.__gevContextStore?.entities.values() || [])
      .filter((e) => e.layerId === 'kardashev')
      .map((e) => e.properties),
  );
async function check(count, key, value) {
  await page.waitForFunction(
    (n, k, v) => {
      const a = Array.from(
        window.__gevContextStore?.entities.values() || [],
      ).filter((e) => e.layerId === 'kardashev');
      return a.length === n && a.every((e) => String(e.properties[k]) === v);
    },
    { timeout: 9000 },
    count,
    key,
    value,
  );
  console.log('PASS', count, key, value);
}
async function load(q) {
  await page.goto(base + q, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#loading-screen.hidden', { timeout: 50000 });
}
try {
  await load('/?kardashev=1&frame=9#v=2&lat=9&lon=13&alt=2900000&pitch=-90');
  await page.waitForSelector('[data-k-root]', { timeout: 13000 });
  await delay(2100);
  await capture('grid');
  await check(166, 'plan', 'Octave');
  await check(166, 'utc', '2013-03-05T09Z');
  const a = await props();
  assert.equal(a.filter((r) => 'signed_flow_MW' in r).length, 95);
  assert.equal(a.filter((r) => 'solar_MW' in r).length, 71);
  await click('plan1');
  await check(166, 'plan', 'Nominal LP');
  await check(166, 'utc', '2013-03-05T09Z');
  assert.notDeepEqual(
    a.map((r) => r.signed_flow_MW),
    (await props()).map((r) => r.signed_flow_MW),
  );
  await seek(12);
  await check(166, 'utc', '2013-03-05T12Z');
  await click('play');
  await page.waitForFunction(
    () => Number(document.querySelector('[data-k-seek]').value) > 12,
    { timeout: 8000 },
  );
  await click('play');
  await click('plan0');
  await check(166, 'plan', 'Octave');
  const utc = (await props())[0].utc;
  await click('evidence');
  await delay(400);
  await capture('evidence');
  assert.match(
    await page.$eval('[data-k-root]', (e) => e.innerText),
    /redispatch/i,
  );
  await click('evidence');
  await click('world');
  await check(40, 'year', '2004');
  await delay(3000);
  await capture('world');
  await seek(14);
  await check(40, 'year', '2018');
  assert.ok(
    (await props()).every((p) => 'gain_pp' in p && 'higher_peak_backup' in p),
  );
  await click('grid');
  await check(166, 'utc', utc);
  await delay(2100);
  await capture('return');
  await page.setViewport({ width: 390, height: 844 });
  await delay(900);
  await capture('mobile');
  assert.ok(
    await page.$eval('[data-k-action="play"]', (e) => {
      const r = e.getBoundingClientRect();
      return r.left >= 0 && r.bottom <= innerHeight && r.width > 0;
    }),
  );
  assert.ok(
    await page.$eval('[data-k-action="play"]', (e) => {
      const r = e.getBoundingClientRect();
      return (
        document.elementFromPoint(
          r.left + r.width / 2,
          r.top + r.height / 2,
        ) === e
      );
    }),
  );
  await click('collapse');
  await page.waitForSelector('.k-collapsed');
  await click('collapse');
  await page.setViewport({ width: 1440, height: 900 });
  await load('/?kardashev=1&frame=36#v=2&lat=9&lon=13&alt=2900000&pitch=-90');
  await check(166, 'utc', '2013-03-06T12Z');
  assert.equal(
    (await props()).filter((p) => Number(p.separate_trial_solar_cut_MW) > 0)
      .length,
    1,
  );
  await delay(2200);
  await capture('repair');
  await load(
    '/?kardashev=1&view=world#v=2&lat=10&lon=20&alt=20000000&pitch=-90',
  );
  await check(40, 'year', '2004');
  const before = requests;
  await load('/?plain=1');
  assert.equal(requests, before);
  assert.equal(await page.$('[data-k-root]'), null);
  assert.equal((await props()).length, 0);
  assert.deepEqual(errors, []);
  console.log('PASS playback, plan, seek, evidence, mobile layout and opt-out');
} catch (e) {
  await capture('failure');
  console.error(
    (await props())[0],
    await page.evaluate(() =>
      document.querySelector('[data-k-root]')?.innerText.slice(0, 450),
    ),
  );
  throw e;
} finally {
  await browser.close();
}
