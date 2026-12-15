/**
 * Deferred styling for the standalone page. index.html links only
 * style.critical.css as render-blocking; the production build marks Cesium's
 * widgets.css and the Google font sheets `media="print" data-gev-async-style`
 * (build/delivery.js) so they stop blocking the first paint. Startup upgrades
 * those links at once and loads style.deferred.css (every panel's styling) as
 * a stylesheet chunk next to the app. Nothing waits for them: the panels stay
 * behind the loading cover while they arrive, and the cover never holds for a
 * stylesheet.
 */

/**
 * Upgrade the page's async stylesheet links to `media="all"` and start the
 * deferred stylesheet. A failure leaves the page unstyled by that sheet, as a
 * failed `<link>` always did; the returned promise never rejects.
 * @param {Document} doc
 * @param {() => Promise<unknown>} [loadDeferred]
 * @returns {Promise<void>}
 */
export function startDeferredStyles(
  doc = globalThis.document,
  loadDeferred = () => import('../../style.deferred.css'),
) {
  for (const link of doc?.querySelectorAll?.('link[data-gev-async-style]') ??
    [])
    link.media = 'all';
  return Promise.resolve()
    .then(loadDeferred)
    .then(
      () => undefined,
      () => undefined,
    );
}
