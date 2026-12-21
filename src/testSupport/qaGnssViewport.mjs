/** Choose the Layers tab only when the mobile shell is showing another sheet or none. */
export function layersSheetClickSelector({ mobile, currentSheet }) {
  return mobile && currentSheet !== 'layers'
    ? '#mobile-tab-bar [data-mobile-sheet="layers"]'
    : null;
}
