/**
 * Fetch the directly configured root while the standalone application and
 * renderer load. The promise belongs to this startup and is consumed once.
 * Other credential routes start when the scene's map engine selects them.
 */
export function prefetchGoogleRoot(apiKey, fetchRoot = globalThis.fetch) {
  const key = String(apiKey || '').trim();
  if (!key || !fetchRoot) return null;
  const url = new URL('https://tile.googleapis.com/v1/3dtiles/root.json');
  url.searchParams.set('key', key);
  let response = fetchRoot(url, {
    headers: { Accept: 'application/json,*/*;q=0.01' },
  })
    .then((result) => (result.ok ? result.json() : null))
    .catch(() => null);
  return {
    url: url.href,
    take() {
      const root = response;
      response = null;
      return root;
    },
  };
}
