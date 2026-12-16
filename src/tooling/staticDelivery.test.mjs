import assert from 'node:assert/strict';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { readFile, rm, writeFile, mkdir, utimes } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import { preview } from 'vite';
import {
  acceptedEncodings,
  asyncHeadHtml,
  cacheControlFor,
  precompressDirectory,
  staticDeliveryPlugin,
} from '../../build/delivery.js';
import { BROWSER_HEADERS } from '../../build/vite.js';
import { makeFixtureRoot } from './fixtureRoot.mjs';

const BUILT_HEAD = `<!DOCTYPE html><html><head>
  <link rel="stylesheet" href="/cesium/Widgets/widgets.css">
  <script src="/cesium/Cesium.js"></script>
  <meta charset="UTF-8" />
  <link rel="stylesheet" href="/style.critical.css" />
  <link href="https://fonts.googleapis.com/css2?family=Inter&display=swap" rel="stylesheet" />
  <script type="module" crossorigin src="/assets/index-abc.js"></script>
  <link rel="stylesheet" crossorigin href="/assets/index-abc.css">
</head><body></body></html>`;

test('the built head defers Cesium and moves widgets and font sheets off the critical path', () => {
  const html = asyncHeadHtml(BUILT_HEAD);
  assert.match(html, /<script defer src="\/cesium\/Cesium\.js"><\/script>/);
  assert.match(
    html,
    /<link rel="preload" as="script" href="\/cesium\/Cesium\.js">/,
  );
  assert.match(
    html,
    /<link rel="preconnect" href="https:\/\/services\.arcgisonline\.com" crossorigin>/,
  );
  assert.match(
    html,
    /<link rel="preconnect" href="https:\/\/tile\.googleapis\.com" crossorigin>/,
  );
  assert.match(
    html,
    /<link rel="stylesheet" href="\/cesium\/Widgets\/widgets\.css" media="print" data-gev-async-style>/,
  );
  assert.match(
    html,
    /href="https:\/\/fonts\.googleapis\.com\/css2\?family=Inter&display=swap" rel="stylesheet" media="print" data-gev-async-style>/,
  );
  // Critical styles and the entry's own CSS stay render-blocking, and no
  // inline handler (the page's CSP forbids them) is introduced.
  assert.match(
    html,
    /<link rel="stylesheet" href="\/style\.critical\.css" \/>/,
  );
  assert.match(
    html,
    /<link rel="stylesheet" crossorigin href="\/assets\/index-abc\.css">/,
  );
  assert.doesNotMatch(html, /\sonload=|\sonerror=/);
  assert.equal(asyncHeadHtml(html), html, 'idempotent');
});

test('a page without Cesium gains no hints', () => {
  const page = '<html><head><title>x</title></head></html>';
  assert.equal(asyncHeadHtml(page), page);
});

test('cache policy by path', () => {
  assert.equal(
    cacheControlFor('/assets/index-abc.js'),
    'public, max-age=31536000, immutable',
  );
  assert.equal(
    cacheControlFor('/cesium/Cesium.js'),
    'public, max-age=86400, stale-while-revalidate=604800',
  );
  assert.equal(
    cacheControlFor('/icons/icon-32.png'),
    cacheControlFor('/cesium/x'),
  );
  assert.equal(cacheControlFor('/'), 'no-cache');
  assert.equal(cacheControlFor('/index.html'), 'no-cache');
  assert.equal(cacheControlFor('/logo.svg'), undefined);
});

test('Accept-Encoding prefers br, honours q=0 and wildcards', () => {
  assert.deepEqual(acceptedEncodings('gzip, deflate, br'), ['br', 'gzip']);
  assert.deepEqual(acceptedEncodings('gzip'), ['gzip']);
  assert.deepEqual(acceptedEncodings('br;q=0, gzip'), ['gzip']);
  assert.deepEqual(acceptedEncodings('*'), ['br', 'gzip']);
  assert.deepEqual(acceptedEncodings(undefined), []);
});

test('precompression writes br and gz sidecars only for large text files', async (t) => {
  const root = await makeFixtureRoot('gev-precompress-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const big = 'body { color: red; }\n'.repeat(500);
  await mkdir(path.join(root, 'assets'));
  await mkdir(path.join(root, 'panel'));
  await writeFile(path.join(root, 'assets', 'a.css'), big);
  await writeFile(path.join(root, 'assets', 'small.css'), 'a{}');
  await writeFile(path.join(root, 'assets', 'photo.png'), big);
  await writeFile(path.join(root, 'panel', 'p.js'), big);
  const totals = await precompressDirectory(root, {
    skipDirectories: [path.join(root, 'panel')],
  });
  assert.equal(totals.files, 1);
  const css = path.join(root, 'assets', 'a.css');
  assert.equal(
    brotliDecompressSync(await readFile(`${css}.br`)).toString(),
    big,
  );
  assert.equal(gunzipSync(await readFile(`${css}.gz`)).toString(), big);
  for (const absent of ['small.css.br', 'photo.png.br', 'photo.png.gz'])
    await assert.rejects(readFile(path.join(root, 'assets', absent)));
  await assert.rejects(readFile(path.join(root, 'panel', 'p.js.br')));
});

function get(origin, route, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request(
      origin + route,
      { method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ res, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('the preview server streams sidecars with immutable caching and no double compression', async (t) => {
  const root = await makeFixtureRoot('gev-delivery-preview-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const css = 'a { color: blue; }\n'.repeat(400);
  await mkdir(path.join(root, 'dist', 'assets'), { recursive: true });
  await mkdir(path.join(root, 'dist', 'cesium'), { recursive: true });
  await writeFile(
    path.join(root, 'dist', 'index.html'),
    '<!doctype html><title>t</title>',
  );
  await writeFile(path.join(root, 'dist', 'assets', 'x-1.css'), css);
  await writeFile(path.join(root, 'dist', 'cesium', 'Cesium.js'), css);
  await writeFile(path.join(root, 'dist', 'cesium', 'logo.bin'), 'plain');
  await precompressDirectory(path.join(root, 'dist'));
  const server = await preview({
    root,
    logLevel: 'silent',
    plugins: [staticDeliveryPlugin({ headers: BROWSER_HEADERS })],
    preview: { host: '127.0.0.1', port: 0 },
  });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;

  const br = await get(origin, '/assets/x-1.css', { 'accept-encoding': 'br' });
  assert.equal(br.res.statusCode, 200);
  assert.equal(br.res.headers['content-encoding'], 'br');
  assert.equal(br.res.headers.vary, 'Accept-Encoding');
  assert.equal(
    br.res.headers['cache-control'],
    'public, max-age=31536000, immutable',
  );
  assert.equal(br.res.headers['content-type'], 'text/css');
  assert.equal(br.res.headers['x-content-type-options'], 'nosniff');
  assert.ok(br.res.headers['content-security-policy']);
  assert.equal(Number(br.res.headers['content-length']), br.body.length);
  assert.equal(brotliDecompressSync(br.body).toString(), css);

  const gz = await get(origin, '/assets/x-1.css', {
    'accept-encoding': 'gzip',
  });
  assert.equal(gz.res.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(gz.body).toString(), css);

  const head = await get(
    origin,
    '/cesium/Cesium.js',
    { 'accept-encoding': 'br' },
    'HEAD',
  );
  assert.equal(head.res.headers['content-encoding'], 'br');
  assert.equal(
    head.res.headers['cache-control'],
    'public, max-age=86400, stale-while-revalidate=604800',
  );
  assert.equal(head.body.length, 0);

  const identity = await get(origin, '/assets/x-1.css');
  assert.equal(identity.res.headers['content-encoding'], undefined);
  assert.equal(identity.body.toString(), css);
  assert.equal(
    identity.res.headers['cache-control'],
    'public, max-age=31536000, immutable',
  );

  const revalidated = await get(origin, '/assets/x-1.css', {
    'accept-encoding': 'br',
    'if-none-match': br.res.headers.etag,
  });
  assert.equal(revalidated.res.statusCode, 304);

  const plain = await get(origin, '/cesium/logo.bin', {
    'accept-encoding': 'br',
  });
  assert.equal(plain.res.headers['content-encoding'], undefined);
  assert.equal(
    plain.res.headers['cache-control'],
    'public, max-age=86400, stale-while-revalidate=604800',
  );

  const index = await get(origin, '/', { 'accept-encoding': 'identity' });
  assert.equal(index.res.headers['cache-control'], 'no-cache');

  // A stale sidecar (older than its file) is never served.
  const file = path.join(root, 'dist', 'assets', 'x-1.css');
  await writeFile(file, css + 'b { top: 0; }\n');
  await utimes(`${file}.br`, new Date(0), new Date(0));
  const stale = await get(origin, '/assets/x-1.css', {
    'accept-encoding': 'br',
  });
  assert.equal(stale.res.headers['content-encoding'], undefined);
  assert.ok(stale.body.toString().endsWith('b { top: 0; }\n'));

  // No path leaves dist/.
  const escape = await get(origin, '/..%2f..%2fpackage.json', {
    'accept-encoding': 'br',
  });
  assert.notEqual(escape.res.headers['content-encoding'], 'br');
});

test('only index queries select an alternate document, including uncompressed responses', async (t) => {
  const root = await makeFixtureRoot('gev-delivery-index-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const dist = path.join(root, 'dist');
  await mkdir(dist, { recursive: true });
  await writeFile(path.join(dist, 'index.html'), 'home');
  await writeFile(path.join(dist, 'alt.html'), 'other'.repeat(400));
  await writeFile(path.join(dist, 'asset.js'), 'asset');
  await precompressDirectory(dist);
  const lookups = [];
  const server = await preview({
    root,
    logLevel: 'silent',
    plugins: [
      staticDeliveryPlugin({
        indexVariant(url) {
          lookups.push(url.pathname);
          if (url.searchParams.get('alt') === '1') return '/alt.html';
        },
      }),
    ],
    preview: { host: '127.0.0.1', port: 0 },
  });
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  assert.equal((await get(origin, '/')).body.toString(), 'home');
  assert.equal((await get(origin, '/asset.js?alt=1')).body.toString(), 'asset');
  assert.deepEqual(lookups, []);
  assert.equal((await get(origin, '/?seed=1')).body.toString(), 'home');
  assert.equal(
    (await get(origin, '/?alt=1')).body.toString(),
    'other'.repeat(400),
  );
  const br = await get(origin, '/index.html?alt=1', {
    'accept-encoding': 'br',
  });
  assert.equal(br.res.headers['cache-control'], 'no-cache');
  assert.equal(brotliDecompressSync(br.body).toString(), 'other'.repeat(400));
  assert.deepEqual(lookups, ['/', '/', '/index.html']);
});
