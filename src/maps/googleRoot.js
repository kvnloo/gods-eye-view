/**
 * @module maps/googleRoot
 * @description Fetch the directly configured Google 3D Tiles root while the
 * application and renderer load, so the tileset need not wait a round trip
 * for it once the renderer is up. The response belongs to this startup and is
 * handed over once; a failed or unused fetch leaves the normal load as it is.
 */
const ROOT = 'https://tile.googleapis.com/v1/3dtiles/root.json';
let pending = null;

/**
 * Start the root fetch for a browser key. Does nothing without a key.
 * @param {string} apiKey
 * @param {typeof fetch} [fetchRoot]
 */
export function prefetchGoogleRoot(apiKey, fetchRoot = globalThis.fetch) {
  const key = String(apiKey || '').trim();
  pending = null;
  if (!key || !fetchRoot) return;
  const url = new URL(ROOT);
  url.searchParams.set('key', key);
  pending = {
    url: url.href,
    response: fetchRoot(url, {
      headers: { Accept: 'application/json,*/*;q=0.01' },
    })
      .then((result) => (result.ok ? result.json() : null))
      .catch(() => null),
  };
}

/**
 * The prefetched root for exactly this URL, once; null for any other URL or
 * after it has been taken.
 * @param {string} url
 * @returns {Promise<object|null>|null}
 */
export function takeGoogleRoot(url) {
  if (pending?.url !== url) return null;
  const { response } = pending;
  pending = null;
  return response;
}
