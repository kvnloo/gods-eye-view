// Run on the Vite dev server after exporting the eur and de packs.
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';

const base = process.argv[2] || 'http://127.0.0.1:5196';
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
async function check(grid) {
  const page = await browser.newPage();
  const requests = [];
  page.on('pageerror', (e) => {
    errors.push(String(e));
    console.error(String(e).slice(0, 300));
  });
  page.on('console', (m) => {
    if (m.type() === 'error' && /pypsa|startup|init failed/i.test(m.text()))
      console.error(m.text().slice(0, 400));
  });
  page.on('request', (r) => {
    if (r.url().startsWith(base + '/pypsa/')) requests.push(r.url());
  });
  const param = grid ? `?pypsaLayers=1&pypsaGrid=${grid}` : '';
  await page.goto(`${base}/${param}#v=2&lat=52&lon=10&alt=4400000&pitch=-90`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForFunction(
    () =>
      window.__godsEyeView?.dataManager &&
      document.getElementById('loading-screen')?.classList.contains('hidden'),
    { timeout: 90000 },
  );
  const ids = await page.evaluate(() =>
    [...window.__godsEyeView.dataManager.layers.keys()].filter((id) =>
      id.startsWith('pypsa-'),
    ),
  );
  console.log('registered', grid || 'flag off', ids);
  assert.equal(requests.length, 0);
  if (!grid) {
    assert.deepEqual(ids, []);
    await page.close();
    return;
  }
  const url = `${base}/pypsa/${grid}/`;
  const read = async (file) => (await fetch(url + file)).json();
  const index = await read('index.json');
  const kinds = [
    'lines',
    'buses',
    ...(grid === 'de' ? ['generators', 'loads', 'storage'] : []),
  ];
  assert.deepEqual(
    ids,
    kinds.map((k) => 'pypsa-' + k),
  );
  const click = async (kind, chip) => {
    const selector =
      `#data-toggles [data-layer-id="pypsa-${kind}"] ` +
      (chip ? `[data-chip-id="${chip}"]` : '.data-toggle-btn');
    await page.waitForSelector(selector, { timeout: 10000 });
    await page.$eval(selector, (el) => {
      if (el.disabled) throw Error('Disabled ' + el.outerHTML);
      el.click();
    });
  };
  async function toggle(kind, enabled) {
    await click(kind);
    await page.waitForFunction(
      (kind, on) => {
        const entry = window.__godsEyeView.dataManager.layers.get(
          'pypsa-' + kind,
        );
        const stats = entry.module.getStats();
        if (stats.error) throw Error(stats.error);
        return (
          entry.enabled === on &&
          Boolean(entry.module.getAnalystRecords(1).length) === on
        );
      },
      { timeout: 30000 },
      kind,
      enabled,
    );
  }
  async function verify(i, scenario, shown = kinds) {
    const [time, file] = index.snapshots[i];
    const value = (await read(file)).cases[scenario];
    await page.waitForFunction(
      (time, scenario) => {
        const layer =
          window.__godsEyeView.dataManager.layers.get('pypsa-lines').module;
        const first = layer.getAnalystRecords(1)[0];
        return (
          first?.snapshot === time &&
          first?.scenario === scenario &&
          !layer.getRowControls()?.info.includes('…')
        );
      },
      { timeout: 25000 },
      time,
      scenario,
    );
    const counts = await page.evaluate(
      (shown, time, scenario, value) => {
        const count = {};
        for (const kind of shown) {
          const id = 'pypsa-' + kind;
          const layer = window.__godsEyeView.dataManager.layers.get(id).module;
          const records = layer.getAnalystRecords();
          const contexts = [
            ...window.__gevContextStore.entities.values(),
          ].filter((c) => c.layerId === id);
          if (
            contexts.length !== records.length ||
            contexts.some(
              (c) =>
                c.properties.snapshot !== time ||
                c.properties.scenario !== scenario,
            )
          )
            throw Error(
              'Stale selection contexts: ' + id + ' ' + contexts.length,
            );
          if (
            records.some(
              (r, j) =>
                r.snapshot !== time ||
                r.scenario !== scenario ||
                (kind === 'lines'
                  ? r.flowMW !== value.flowMW[j] ||
                    r.limitMW !== value.limitMW[j] ||
                    r.loadingPct !== (Math.abs(r.flowMW) / r.limitMW) * 100
                  : kind !== 'buses' &&
                    (r.powerMW !== value[kind][j] ||
                      (kind === 'storage' && r.socMWh !== value.socMWh[j]))),
            )
          )
            throw Error('Wrong values: ' + id);
          count[kind] = layer.getStats().count;
        }
        return count;
      },
      shown,
      time,
      scenario,
      value,
    );
    for (const kind of shown) assert.equal(counts[kind], index[kind].length);
    console.log(grid, time, scenario, counts);
  }
  for (const k of kinds) await toggle(k, true);
  await verify(0, 'base');
  assert.equal(requests.length, 2);
  await click('lines', 'zoom');
  const selected = await page.evaluate(async () => {
    const { selectEntityContext } = await import('/src/data/contextStore.js');
    const record = [...window.__gevContextStore.entities.values()].find(
      (c) => c.layerId === 'pypsa-lines',
    );
    return selectEntityContext(record.entity).id;
  });
  await click('lines', 'case');
  await verify(0, index.cases[1]);
  assert.deepEqual(
    await page.evaluate(() => {
      const { selectedEntityId, entities } = window.__gevContextStore;
      return [
        selectedEntityId,
        entities.get(selectedEntityId)?.properties.scenario,
      ];
    }),
    [selected, index.cases[1]],
  );
  assert.equal(requests.length, 2);
  await toggle('buses', false);
  await click('lines', 'next');
  await verify(
    1,
    index.cases[1],
    kinds.filter((k) => k !== 'buses'),
  );
  await toggle('buses', true);
  await verify(1, index.cases[1]);
  assert.equal(requests.length, 3);
  if (grid === 'eur') {
    await click('buses', 'later');
    await verify(13, index.cases[1]);
  }
  for (const kind of kinds) await toggle(kind, false);
  assert.equal(
    await page.evaluate(
      () =>
        [...window.__gevContextStore.entities.values()].filter((c) =>
          c.layerId.startsWith('pypsa-'),
        ).length,
    ),
    0,
  );
  await page.close();
}
try {
  for (const grid of ['', 'eur', 'de']) await check(grid);
  assert.deepEqual(errors, []);
  console.log('PyPSA browser QA passed');
} finally {
  await browser.close();
}
