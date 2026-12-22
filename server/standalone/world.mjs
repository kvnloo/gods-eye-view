// Dedicated local campaign. No Nexus mount, upload endpoint or LAN sender API.
import { createServer } from 'node:http';
import {
  readFileSync,
  createReadStream,
  statSync,
  realpathSync,
} from 'node:fs';
import { resolve, extname } from 'node:path';
import { homedir, networkInterfaces } from 'node:os';
import { createCastRooms, handleCast, ROOM_PATTERN } from './castRelay.js';
const root = resolve(homedir(), '.local/share/gev-layers/world');
const site = realpathSync(
  process.env.GEV_CAMPAIGN_SITE || resolve(root, 'site'),
);
const port = Number(process.env.GEV_CAMPAIGN_PORT || 5199),
  screenPort = 8803;
const types = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json',
  '.geojson': 'application/geo+json',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
  '.ktx2': 'image/ktx2',
  '.gif': 'image/gif',
  '.xml': 'application/xml',
  '.bin': 'application/octet-stream',
  '.webmanifest': 'application/manifest+json',
  '.avif': 'image/avif',
};
let screen,
  origin,
  timeout,
  rooms = createCastRooms();
const paired = new Set();
function close() {
  clearTimeout(timeout);
  screen?.close();
  screen?.closeAllConnections();
  screen = origin = null;
  rooms = createCastRooms();
  paired.clear();
}
async function open() {
  if (screen) return origin;
  const host = (networkInterfaces().en0 || []).find(
    (p) =>
      p.family === 'IPv4' &&
      /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(p.address),
  )?.address;
  if (!host) throw Error('No private LAN');
  const s = createServer(handler(true, `${host}:${screenPort}`));
  await new Promise((ok, fail) =>
    s.once('error', fail).listen(screenPort, host, ok),
  );
  screen = s;
  origin = `http://${host}:${screenPort}`;
  timeout = setTimeout(close, 14400000);
  return origin;
}
function handler(lan, allowedHost) {
  return async (req, res) => {
    const finish = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const redirect = (location) => {
      res.writeHead(302, { location });
      res.end();
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      if (
        req.headers.host !== allowedHost ||
        (req.headers.origin && req.headers.origin !== 'http://' + allowedHost)
      )
        return finish(403, {});
      const url = new URL(req.url, 'http://' + allowedHost);
      const p = url.pathname;
      if (req.method === 'POST') {
        if (
          req.headers['content-type'] !== 'application/json' ||
          req.headers.origin !== 'http://' + allowedHost
        )
          return finish(403, {});
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 4096) return finish(413, {});
        }
        const body = JSON.parse(raw);
        if (!body || typeof body !== 'object') return finish(400, {});
        if (!lan && p === '/api/open')
          return finish(200, { origin: await open() });
        if (!lan && p === '/api/close') {
          close();
          return finish(200, {});
        }
        if (!screen || !p.startsWith('/api/cast/')) return finish(404, {});
        const action = p.slice('/api/cast/'.length);
        if (lan) {
          if (
            action !== 'tv' ||
            !ROOM_PATTERN.test(body.room) ||
            (!paired.has(body.room) &&
              req.socket.remoteAddress !== process.env.GEV_SAMSUNG_TV_IP)
          )
            return finish(403, {});
          body.frame = null;
          body.status = { name: 'Campaign TV' };
        } else {
          if (!['config', 'peek', 'send', 'samsung', 'frame'].includes(action))
            return finish(403, {});
          if (action === 'send') {
            const [kind, key, pin, ...extra] = String(body.hash).split('|');
            const missions = JSON.parse(
              readFileSync(resolve(root, 'tv.json')),
            ).missions;
            if (
              !ROOM_PATTERN.test(body.room) ||
              (pin &&
                !missions.some((m) => m.kind !== 'network' && m.id === pin)) ||
              extra.length ||
              !['all', 'network', 'project', 'model', 'field'].includes(kind) ||
              ![
                'network',
                ...missions
                  .filter((m) => m.kind !== 'network')
                  .map((m) => m.id),
              ].includes(key)
            )
              return finish(400, {});
            paired.add(body.room);
          }
        }
        const [code, data] = await handleCast(action, body, {
          rooms,
          port: screenPort,
          env: { ...process.env, GEV_CAST_TV_ORIGIN: origin },
        });
        return finish(code, data);
      }
      if (!['GET', 'HEAD'].includes(req.method)) return finish(405, {});
      if (p === '/campaign/data.json')
        return finish(
          200,
          JSON.parse(
            readFileSync(
              resolve(
                root,
                lan || url.searchParams.has('tv') ? 'tv.json' : 'private.json',
              ),
            ),
          ),
        );
      if (!lan && p.startsWith('/explore/')) {
        const sub = p.slice(9).replace(/^\/+/, '');
        if (
          !['', 'illinois', 'water', 'europe', 'city', 'buildings'].includes(
            sub,
          )
        )
          return finish(404, {});
        return redirect('http://127.0.0.1:5198/' + sub + url.search);
      }
      if (
        p === '/' &&
        (url.searchParams.get('campaign') !== '1' ||
          (lan && !url.searchParams.has('tv')))
      ) {
        url.searchParams.set('campaign', '1');
        if (lan && !url.searchParams.has('tv')) url.searchParams.set('tv', '1');
        return redirect(
          '/' + url.search + '#v=2&lat=31&lon=-55&alt=19300000&pitch=-90',
        );
      }
      const rel = p === '/' ? 'index.html' : decodeURIComponent(p).slice(1);
      const type = types[extname(rel)];
      if (!type || rel.startsWith('.') || rel.includes('..'))
        return finish(404, {});
      let file;
      try {
        file = realpathSync(resolve(site, rel));
      } catch {
        return finish(404, {});
      }
      if (!file.startsWith(site + '/') || !statSync(file).isFile())
        return finish(403, {});
      res.writeHead(200, { 'Content-Type': type });
      if (req.method === 'HEAD') return res.end();
      createReadStream(file)
        .on('error', () => res.destroy())
        .pipe(res);
    } catch (e) {
      if (!res.headersSent)
        finish(500, { error: 'Campaign resource unavailable' });
      else res.destroy();
    }
  };
}
createServer(handler(false, '127.0.0.1:' + port)).listen(
  port,
  '127.0.0.1',
  () => console.log('World Campaign http://127.0.0.1:' + port),
);
