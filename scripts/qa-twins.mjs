// Production QA for the local server with the pinned source packs.
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';

const base = process.argv[2] || 'http://127.0.0.1:5198';
const browser = await puppeteer.launch({
  headless: 'shell',
  defaultViewport: { width: 1440, height: 900 },
  args: [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});
const errors = [];
const presets = {
  '/?plain=1': {},
  '/': { 'pypsa-lines': 852, 'pypsa-weather': 262 },
  '/europe': { 'pypsa-lines': 1671, 'pypsa-weather': 8 },
  '/demand': { 'twin-demand': 2 },
  '/city': { 'twin-roads': 2168, 'twin-signals': 31, 'twin-junctions': 20 },
  '/buildings': { 'twin-buildings': 2931, 'twin-roads': 2168 },
  '/corridors': { 'twin-corridors': 9 },
  '/design': { 'twin-design': 50 },
  '/illinois': { 'twin-counties': 102 },
  '/water': { 'twin-water': 50 },
  '/tasks': { 'twin-tasks': 4 },
  '/briefs': { 'twin-briefs': 1 },
};
async function check(route, expected) {
  const page = await browser.newPage();
  const requests = [];
  const counts = () => {
    const result = {};
    for (const { layerId: id } of window.__gevContextStore?.entities.values() ||
      []) {
      if (/^(twin|pypsa)-/.test(id)) result[id] = (result[id] || 0) + 1;
    }
    return result;
  };
  const click = async (id, chip) => {
    const q =
      `#data-toggles [data-layer-id="${id}"] ` +
      (chip ? `[data-chip-id="${chip}"]` : '.data-toggle-btn');
    await page.waitForSelector(q, { timeout: 8000 });
    await page.$eval(q, (button) => {
      assertEnabled(button);
      button.click();
      function assertEnabled(b) {
        if (b.disabled) throw Error('Disabled ' + b.outerHTML);
      }
    });
  };
  page.on('pageerror', (e) => {
    errors.push(String(e));
    console.error(String(e).slice(0, 250));
  });
  page.on('request', (r) => {
    if (
      r.url().startsWith(base) &&
      /^\/(twins|pypsa)\//.test(new URL(r.url()).pathname)
    )
      requests.push(r.url());
  });
  page.on('response', (r) => {
    if (requests.includes(r.url()) && r.status() >= 400) errors.push(r.url());
  });
  try {
    await page.goto(base + route, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#loading-screen.hidden', { timeout: 50000 });
    await page.waitForFunction(
      (expected) => {
        const rows = [...(window.__gevContextStore?.entities.values() || [])];
        return Object.entries(expected).every(
          ([id, count]) =>
            rows.filter((r) => r.layerId === id).length === count,
        );
      },
      { timeout: 18000 },
      expected,
    );
    assert.deepEqual(await page.evaluate(counts), expected);
    if (route.includes('plain')) assert.deepEqual(requests, []);
    if ('pypsa-weather' in expected) {
      await click('pypsa-lines', 'next');
      const stamp =
        route === '/' ? '2011-01-01T13:00:00' : '2013-01-07T13:00:00';
      await page.waitForFunction(
        (time) => {
          const rows = [...window.__gevContextStore.entities.values()];
          return (
            rows.some((r) => r.layerId === 'pypsa-weather') &&
            rows.some((r) => r.layerId === 'pypsa-lines') &&
            rows.every((r) =>
              r.layerId === 'pypsa-lines'
                ? r.properties.snapshot === time
                : r.layerId !== 'pypsa-weather' ||
                  r.properties.valid_time_utc === time + 'Z',
            )
          );
        },
        { timeout: 15000 },
        stamp,
      );
      await click('pypsa-weather');
      await page.waitForFunction(
        () =>
          ![...window.__gevContextStore.entities.values()].some(
            (r) => r.layerId === 'pypsa-weather',
          ),
      );
      await click('pypsa-weather');
      await page.waitForFunction(
        (n) =>
          [...window.__gevContextStore.entities.values()].filter(
            (r) => r.layerId === 'pypsa-weather',
          ).length === n,
        { timeout: 8000 },
        expected['pypsa-weather'],
      );
      assert.equal(
        requests.filter((r) => r.endsWith('/weather.json')).length,
        1,
      );
    }
    if (route === '/demand') {
      await click('twin-demand', 'peak');
      await page.waitForFunction(() =>
        document
          .querySelector('#data-toggles [data-layer-id="twin-demand"]')
          .textContent.includes('348.44 kW'),
      );
      const peak = await page.evaluate(() =>
        [...window.__gevContextStore.entities.values()]
          .filter((r) => r.layerId === 'twin-demand')
          .map((r) => r.properties),
      );
      assert.equal(peak.length, 2);
      assert(peak.every((p) => p.source_model_time === '2017/07/20 11:00:00'));
      assert.equal(
        peak.reduce((a, p) => a + p.facility_kw, 0).toFixed(2),
        '348.44',
      );
      await click('twin-demand', 'prev');
      await page.waitForFunction(() =>
        [...window.__gevContextStore.entities.values()].some(
          (r) => r.properties?.source_model_time === '2017/07/20 10:00:00',
        ),
      );
    }
    console.log('PASS', route, await page.evaluate(counts));
  } catch (e) {
    console.error(
      'FAIL',
      route,
      await page.evaluate(counts),
      requests.map((s) => s.slice(-39)),
      await page.evaluate(() =>
        document.getElementById('loading-screen')?.textContent?.slice(-200),
      ),
    );
    throw e;
  } finally {
    await page.close();
  }
}
try {
  for (const [path, expected] of Object.entries(presets))
    if (!process.argv[3] || process.argv.slice(3).includes(path))
      await check(path, expected);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
