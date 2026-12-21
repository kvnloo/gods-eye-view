import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layersSheetClickSelector } from './qaGnssViewport.mjs';

test('desktop needs no mobile tab click', () => {
  assert.equal(
    layersSheetClickSelector({ mobile: false, currentSheet: null }),
    null,
  );
});

test('mobile opens Layers from a closed sheet or a different tab', () => {
  for (const currentSheet of [null, 'context', 'more']) {
    assert.equal(
      layersSheetClickSelector({ mobile: true, currentSheet }),
      '#mobile-tab-bar [data-mobile-sheet="layers"]',
    );
  }
});

test('mobile keeps Layers open on repeated row visits', () => {
  assert.equal(
    layersSheetClickSelector({ mobile: true, currentSheet: 'layers' }),
    null,
  );
});
