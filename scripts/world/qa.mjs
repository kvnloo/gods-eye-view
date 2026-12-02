import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import puppeteer from 'puppeteer';
const out = homedir() + '/.local/share/gev-layers/world/';
const base = 'http://127.0.0.1:5199';
const browser = await puppeteer.launch({
  headless: 'shell',
  args: [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
  ],
});
const errors = [];
const init = async (w, h, url) => {
  const p = await browser.newPage();
  await p.setViewport({ width: w, height: h });
  p.on('pageerror', (e) => {
    errors.push(e.message);
    console.log('pageerror', e.message.slice(0, 180));
  });
  p.on('console', (m) => {
    if (/campaign|TypeError|SyntaxError/i.test(m.text()))
      console.log(m.text().slice(0, 150));
  });
  p.on('response', (r) => {
    const u = new URL(r.url());
    if (r.status() >= 400 && u.origin === new URL(url).origin)
      console.log('HTTP', r.status(), u.pathname);
  });
  await p.goto(url, { waitUntil: 'domcontentloaded' });
  try {
    await p.waitForFunction(
      () =>
        document.body.dataset.campaignSelection &&
        document.querySelector('.wc-root'),
      { timeout: 30000 },
    );
  } catch (e) {
    console.log(
      await p.evaluate(() => [
        document.body.innerText.slice(0, 160),
        document.body.className,
        !!window.__gevContextStore,
      ]),
    );
    throw e;
  }
  return p;
};
const selection = (p, id) =>
  p.waitForFunction(
    (v) => document.body.dataset.campaignSelection === v,
    { timeout: 12000 },
    id,
  );
const capture = async (p, name) => {
  await p.evaluate(
    () =>
      new Promise((r) => {
        let start = performance.now();
        function frame() {
          if (performance.now() - start > 4500) r();
          else requestAnimationFrame(frame);
        }
        frame();
      }),
  );
  await p.screenshot({ path: out + name + '.png' });
};
const button = (p, text) =>
  p.$$eval(
    '.wc-pair button',
    (els, text) => els.find((n) => n.textContent === text).click(),
    text,
  );
const describe = (p) =>
  p.evaluate(() => [
    document.querySelector('.wc-brief-title').innerText,
    document.querySelectorAll('.wc-row').length,
    window.__gevContextStore?.entities?.size,
    document.querySelector('.wc-root').className,
  ]);
let p, tv;
try {
  p = await init(1440, 900, base);
  await selection(p, 'coco');
  await capture(p, 'campaign');
  console.log('sender', await describe(p));
  console.log(
    'credit placement',
    await p.$$eval(
      '[class*=credit], [class*=Credit], .cesium-viewer-bottom, .cesium-widget-credits',
      (els) =>
        els
          .filter((e) => e.offsetWidth)
          .slice(0, 6)
          .map((e) => [
            e.className,
            e.getBoundingClientRect().x,
            e.getBoundingClientRect().y,
            e.offsetWidth,
          ]),
    ),
  );
  await p.click('.wc-track');
  assert(await p.$('.wc-flag-tracked'));
  await p.click('.wc-cast');
  await p.waitForSelector('.wc-pair a[href]', { timeout: 5000 });
  const url = await p.$eval('.wc-pair a', (a) => a.href);
  tv = await init(1920, 1080, url);
  assert(await tv.$('.wc-root.wc-tv'));
  await tv.waitForSelector('.wc-flag-tracked', { timeout: 12000 });
  console.log('receiver', await describe(tv));
  await p.waitForFunction(
    () =>
      document
        .querySelector('.wc-pair')
        .textContent.includes('Receiver connected'),
    { timeout: 10000 },
  );
  await button(p, 'Back to globe');
  await p.bringToFront();
  await p.click('.wc-chip.wc-k-model');
  await p.click('.wc-row.wc-k-model');
  await selection(p, 'grid');
  console.log('model', await describe(p));
  await tv.bringToFront();
  await selection(tv, 'grid');
  await capture(tv, 'tv');
  console.log('synced', await describe(tv));
  const flags = await tv.evaluate(async () => {
    const data = await (await fetch('/campaign/data.json')).json();
    const groups = data.missions.filter((m) => m.kind === 'network');
    return [
      groups.length,
      groups.every((m) => m.sources.length === 0 && parseInt(m.summary) >= 3),
      data.missions.every((m) => !m.link),
      ...(await Promise.all(
        ['/graph.json', '/private.json', '/explore/water'].map(
          async (path) => (await fetch(path)).status,
        ),
      )),
      (
        await fetch('/api/cast/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
    ];
  });
  console.log('TV privacy', flags);
  assert.deepEqual(flags.slice(1), [true, true, 404, 404, 404, 403]);
  await p.bringToFront();
  assert(
    (await p.$eval('.wc-actions a', (a) => a.href)).startsWith(
      base + '/explore/',
    ),
  );
  await p.click('.wc-chip.wc-k-project');
  for (const [title, id] of [
    ['OpenFUSIONToolkit', 'repo-openfusiontoolkit--openfusiontoolkit'],
    ['mcap', 'repo-foxglove--mcap'],
    ['ada', 'repo-ada-url--ada'],
    ['PyPSA', 'repo-pypsa--pypsa'],
  ]) {
    const row = await p.$$('button.wc-row.wc-k-project');
    const index = await p.$$eval(
      'button.wc-row.wc-k-project',
      (nodes, term) =>
        nodes.findIndex((n) =>
          n.innerText.toLowerCase().includes(term.toLowerCase()),
        ),
      title,
    );
    assert.notEqual(index, -1);
    await row[index].click();
    await selection(p, id);
    await selection(tv, id);
  }
  console.log('project', await describe(tv));
  await p.click('.wc-chip.wc-k-network');
  await p.click('.wc-row.wc-k-network');
  await tv.waitForFunction(
    () => document.body.dataset.campaignSelection.startsWith('circle-'),
    { timeout: 10000 },
  );
  console.log('network redacted');
  await p.click('.wc-cast');
  await button(p, 'Stop sharing');
  await p.waitForFunction(() => !document.querySelector('.wc-pair'));
  assert.deepEqual(errors, []);
  console.log('PASS');
} catch (err) {
  if (p)
    console.log(
      'pair',
      await p.$$eval('.wc-pair p', (els) =>
        els.map((e) => e.textContent.slice(0, 85)),
      ),
    );
  throw err;
} finally {
  if (p)
    await p
      .evaluate(() =>
        fetch('/api/close', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
      )
      .catch(() => {});
  await browser.close();
}
