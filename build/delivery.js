/**
 * How the production build reaches the browser: a head that does not block
 * on Cesium, Cesium's widget CSS or the Google font sheets, Brotli and Gzip
 * copies of every large text file, and a preview server that sends those
 * copies with the caching each kind of file deserves. The panel build
 * (build/panel.js) is a single file set an MCP server hands over, so none of
 * this applies to it.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { PANEL_BASE } from './panel.js';

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** The marker the page's startup script looks for (src/standalone/deferredStyles.js). */
export const ASYNC_STYLE_ATTRIBUTE = 'data-gev-async-style';

const ASYNC_STYLE_HREF =
  /^(?:https:\/\/fonts\.googleapis\.com\/|.*\/cesium\/Widgets\/widgets\.css$)/;

/** Files a sidecar is worth writing for, with their Content-Type. */
export const COMPRESSIBLE_TYPES = Object.freeze({
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.geojsonl': 'application/geo+json-seq',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
});
export const MIN_COMPRESSIBLE_BYTES = 1024;

const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATED_STATIC =
  'public, max-age=86400, stale-while-revalidate=604800';

/** The Cache-Control a built path deserves, or undefined to leave it be. */
export function cacheControlFor(pathname) {
  if (
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === '/sw.js' ||
    pathname === '/sw-manifest.json'
  )
    return 'no-cache';
  // Vite hashes every file under /assets/, so a URL never changes meaning.
  if (pathname.startsWith('/assets/')) return IMMUTABLE;
  if (
    pathname.startsWith('/cesium/') ||
    pathname.startsWith('/icons/') ||
    pathname.startsWith('/hum-relief/')
  )
    return REVALIDATED_STATIC;
  return undefined;
}

function attributeOf(tag, name) {
  return new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
    .exec(tag)
    ?.slice(1)
    .find((value) => value !== undefined);
}

/**
 * Move Cesium's widgets.css and Google fonts off the first-paint path.
 * The standalone bootstrap switches them to screen media when it starts;
 * imagery hosts are connected alongside the critical resources.
 */
export function asyncHeadHtml(html) {
  const rewritten = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\srel\s*=\s*["']stylesheet["']/i.test(tag)) return tag;
    const href = attributeOf(tag, 'href');
    if (!href || !ASYNC_STYLE_HREF.test(href)) return tag;
    if (/\smedia\s*=/i.test(tag)) return tag;
    return tag.replace(/\s*\/?>$/, ` media="print" ${ASYNC_STYLE_ATTRIBUTE}>`);
  });
  const hints = [
    '<link rel="preconnect" href="https://services.arcgisonline.com" crossorigin>',
    // Photorealistic 3D Tiles: the TLS handshake is paid before the root
    // tileset request, not after the Cesium bundle has parsed.
    '<link rel="preconnect" href="https://tile.googleapis.com" crossorigin>',
  ].filter((hint) => !rewritten.includes(hint));
  if (!hints.length || rewritten === html) return rewritten;
  return rewritten.replace(
    /<head([^>]*)>/i,
    `<head$1>\n    ${hints.join('\n    ')}`,
  );
}

/** Vite plugin applying {@link asyncHeadHtml} to the standalone production build. */
export function asyncHeadPlugin() {
  let applies = false;
  let base;
  return {
    name: 'gev-async-head',
    configResolved(config) {
      applies = config.command === 'build' && config.base !== PANEL_BASE;
      base = config.base;
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle }) {
        if (!applies) return html;
        const startupEntries = [
          '/src/standalone/bootApplication.js',
          '/src/standalone/scene.js',
          '/src/render/cesium/application.js',
          '/src/render/cesium/applicationViewer.js',
        ];
        const backgroundEntries = [
          '/src/app/layerModules.js',
          '/src/standalone/controls.js',
          '/src/standalone/data.js',
          '/src/standalone/tools.js',
          '/src/ui/views/ContextView.vue',
        ];
        const preloads = new Set();
        const preload = (chunk) => {
          if (chunk?.type !== 'chunk' || preloads.has(chunk)) return;
          preloads.add(chunk);
          for (const dependency of chunk.imports) preload(bundle[dependency]);
        };
        for (const chunk of Object.values(bundle ?? {})) {
          const source = chunk.facadeModuleId?.replaceAll('\\', '/');
          if (source && startupEntries.some((entry) => source.endsWith(entry)))
            preload(chunk);
        }
        const priority = [...preloads].sort(
          (a, b) =>
            Number(b.name === 'cesium-engine') -
            Number(a.name === 'cesium-engine'),
        );
        const background = Object.values(bundle ?? {}).filter(
          (chunk) =>
            chunk.type === 'chunk' &&
            !preloads.has(chunk) &&
            backgroundEntries.some((entry) =>
              chunk.facadeModuleId?.replaceAll('\\', '/').endsWith(entry),
            ),
        );
        const tags = [...priority, ...background].map((entry) => ({
          tag: 'link',
          attrs: {
            rel: 'modulepreload',
            crossorigin: true,
            href: base + entry.fileName,
            ...(entry.name === 'cesium-engine'
              ? { fetchpriority: 'high' }
              : {}),
            ...(preloads.has(entry) ? {} : { fetchpriority: 'low' }),
          },
          injectTo: 'head',
        }));
        return { html: asyncHeadHtml(html), tags };
      },
    },
  };
}

async function* walk(directory, skip) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!skip(file)) yield* walk(file, skip);
    } else if (entry.isFile()) {
      yield file;
    }
  }
}

/**
 * Write `.br` and `.gz` next to every large text file in `outDir`. A copy is
 * kept only when it is smaller than the file.
 * @returns {Promise<{files: number, brotliBytes: number, rawBytes: number}>}
 */
export async function precompressDirectory(
  outDir,
  { skipDirectories = [], quality = 6, concurrency = 8 } = {},
) {
  const skipped = new Set(skipDirectories.map((dir) => path.resolve(dir)));
  const work = [];
  for await (const file of walk(outDir, (dir) =>
    skipped.has(path.resolve(dir)),
  )) {
    if (!(path.extname(file) in COMPRESSIBLE_TYPES)) continue;
    work.push(file);
  }
  const totals = { files: 0, brotliBytes: 0, rawBytes: 0 };
  let next = 0;
  const worker = async () => {
    while (next < work.length) {
      const file = work[next++];
      const body = await readFile(file);
      if (body.length <= MIN_COMPRESSIBLE_BYTES) continue;
      const [br, gz] = await Promise.all([
        brotli(body, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]:
              body.length > 16 * 1024 && /\.(js|css)$/.test(file)
                ? 11
                : quality,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length,
          },
        }),
        gzipAsync(body, { level: 6 }),
      ]);
      const writes = [];
      if (br.length < body.length) writes.push(writeFile(`${file}.br`, br));
      if (gz.length < body.length) writes.push(writeFile(`${file}.gz`, gz));
      await Promise.all(writes);
      totals.files += 1;
      totals.rawBytes += body.length;
      totals.brotliBytes += Math.min(br.length, body.length);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return totals;
}

/** The encodings a request accepts, best first (`br` over `gzip`). */
export function acceptedEncodings(header) {
  const accepted = new Map();
  for (const part of String(header ?? '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    const q = params
      .map((param) => /^\s*q\s*=\s*([\d.]+)\s*$/.exec(param)?.[1])
      .find((value) => value !== undefined);
    accepted.set(name, q === undefined ? 1 : Number(q));
  }
  return ['br', 'gzip'].filter(
    (encoding) => (accepted.get(encoding) ?? accepted.get('*') ?? 0) > 0,
  );
}

/** A tracker the Cesium plugin's own copy reports through. */
export function trackCloseBundle(plugins) {
  const tracker = {
    done: Promise.resolve(),
    reset() {
      tracker.done = new Promise((resolve) => {
        tracker.resolve = resolve;
      });
    },
    resolve() {},
  };
  for (const plugin of [plugins].flat()) {
    if (plugin?.name !== 'vite-plugin-cesium' || !plugin.closeBundle) continue;
    const original = plugin.closeBundle;
    plugin.closeBundle = async function (...args) {
      try {
        return await original.apply(this, args);
      } finally {
        tracker.resolve();
      }
    };
  }
  return tracker;
}

const encodingExtension = { br: '.br', gzip: '.gz' };

async function listRelativeFiles(dir, prefix) {
  const results = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...(await listRelativeFiles(full, rel)));
    } else if (
      entry.isFile() &&
      !entry.name.endsWith('.br') &&
      !entry.name.endsWith('.gz')
    ) {
      results.push(rel);
    }
  }
  return results.sort();
}

/**
 * Emit `dist/sw-manifest.json` with a deterministic build version and the core
 * shell, startup `/assets/*`, offline globe `/cesium/*`, and `/hum-relief/*`
 * URLs for `public/sw.js` to precache cleanly.
 */
export async function writeServiceWorkerManifest(outDir) {
  const indexPath = path.join(outDir, 'index.html');
  let html = '';
  try {
    html = await readFile(indexPath, 'utf8');
  } catch {
    return null;
  }
  const exists = async (urlPath) => {
    const info = await stat(path.join(outDir, urlPath.slice(1))).catch(
      () => null,
    );
    return Boolean(info?.isFile());
  };
  const assetMatches = new Set();
  for (const match of html.matchAll(
    /(?:href|src)=["'](\/assets\/[^"'?#]+)["']/gi,
  )) {
    assetMatches.add(match[1]);
  }
  const candidateShell = [
    '/style.critical.css',
    '/style.deferred.css',
    '/logo.svg',
    '/manifest.webmanifest',
    '/icons/icon-32.png',
    '/icons/icon-180.png',
  ];
  const shell = ['/'];
  for (const urlPath of candidateShell) {
    if (await exists(urlPath)) shell.push(urlPath);
  }
  const candidateCesium = [
    '/cesium/Widgets/widgets.css',
    '/cesium/Assets/Textures/NaturalEarthII/0/0/0.jpg',
    '/cesium/Assets/Textures/NaturalEarthII/0/1/0.jpg',
    '/cesium/Assets/IAU2006_XYS/IAU2006_XYS_17.json',
    '/cesium/Assets/approximateTerrainHeights.json',
  ];
  const cesium = [];
  for (const urlPath of candidateCesium) {
    if (await exists(urlPath)) cesium.push(urlPath);
  }
  const assets = [...assetMatches].sort();
  const humRelief = await listRelativeFiles(
    path.join(outDir, 'hum-relief'),
    '/hum-relief',
  );
  const hash = createHash('sha256')
    .update(html)
    .update(JSON.stringify({ shell, assets, cesium, humRelief }))
    .digest('hex')
    .slice(0, 12);
  const manifest = {
    version: `gev-sw-${hash}`,
    shell,
    assets,
    cesium,
    humRelief,
  };
  await writeFile(
    path.join(outDir, 'sw-manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8',
  );
  return manifest;
}

/**
 * Vite plugin: precompressed sidecars at build time; at preview time those
 * sidecars streamed straight out, with the caching of {@link cacheControlFor}.
 * @param {{ after?: { reset(): void, done: Promise<unknown> }, headers?: Record<string, string> }} [options]
 *   `after` holds the build open until Cesium's files are copied in;
 *   `headers` are the security headers every response carries.
 */
export function staticDeliveryPlugin({ after, headers = {} } = {}) {
  let config;
  let applies = false;
  return {
    name: 'gev-static-delivery',
    configResolved(resolved) {
      config = resolved;
      applies = resolved.base !== PANEL_BASE;
    },
    buildStart() {
      after?.reset();
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      async handler() {
        if (!applies || config?.command !== 'build') return;
        await after?.done;
        const outDir = path.resolve(config.root, config.build.outDir);
        await writeServiceWorkerManifest(outDir);
        const started = performance.now();
        const totals = await precompressDirectory(outDir, {
          skipDirectories: [path.join(outDir, PANEL_BASE.replace(/\//g, ''))],
        });
        const seconds = ((performance.now() - started) / 1000).toFixed(1);
        config.logger.info(
          `precompressed ${totals.files} files in ${seconds}s (${(totals.rawBytes / 1048576).toFixed(1)} MB -> ${(totals.brotliBytes / 1048576).toFixed(1)} MB br)`,
        );
      },
    },
    configurePreviewServer(server) {
      if (!applies) return;
      const outDir = path.resolve(
        server.config.root,
        server.config.build.outDir,
      );
      server.middlewares.use((req, res, next) => {
        void serveBuilt(outDir, headers, req, res).then(
          (handled) => {
            if (!handled) next();
          },
          (error) => next(error),
        );
      });
    },
  };
}

/** Serve a built file's sidecar. Resolves false when the request is not ours. */
async function serveBuilt(outDir, headers, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let pathname;
  try {
    pathname = decodeURIComponent(
      new URL(req.url || '/', 'http://localhost').pathname,
    );
  } catch {
    return false;
  }
  if (pathname.startsWith(PANEL_BASE) || pathname.includes('\0')) return false;
  const requested = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(outDir, requested);
  if (file !== outDir && !file.startsWith(outDir + path.sep)) return false;
  const original = await stat(file).catch(() => null);
  if (!original?.isFile()) return false;

  const cacheControl = cacheControlFor(pathname);
  if (cacheControl) {
    // The static server states its own revalidation; this says the file's.
    const setHeader = res.setHeader.bind(res);
    setHeader('Cache-Control', cacheControl);
    res.setHeader = (name, value) =>
      String(name).toLowerCase() === 'cache-control'
        ? res
        : setHeader(name, value);
  }

  const contentType = COMPRESSIBLE_TYPES[path.extname(file)];
  // A Range is answered from the original bytes, which the static server does.
  if (!contentType || req.headers.range) return false;
  for (const encoding of acceptedEncodings(req.headers['accept-encoding'])) {
    const sidecar = await stat(file + encodingExtension[encoding]).catch(
      () => null,
    );
    if (!sidecar?.isFile() || sidecar.mtimeMs < original.mtimeMs - 1000)
      continue;
    const etag = `W/"${sidecar.size}-${Math.trunc(sidecar.mtimeMs)}-${encoding}"`;
    for (const [name, value] of Object.entries(headers))
      res.setHeader(name, value);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Encoding', encoding);
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      res.statusCode = 304;
      res.end();
      return true;
    }
    res.setHeader('Content-Length', sidecar.size);
    res.statusCode = 200;
    if (req.method === 'HEAD') {
      res.end();
      return true;
    }
    await new Promise((resolve, reject) => {
      const stream = createReadStream(file + encodingExtension[encoding]);
      stream.on('error', reject);
      res.on('close', resolve);
      stream.pipe(res);
    });
    return true;
  }
  return false;
}
