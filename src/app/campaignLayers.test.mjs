import assert from 'node:assert/strict';
import test from 'node:test';
import { campaignFeatures, createCampaignLayers } from './campaignLayers.js';

const site = {
  id: 'a',
  kind: 'project',
  title: 'Project',
  stage: 'Merged',
  place: 'Country',
  lat: 1,
  lon: 1,
  hex: [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 0],
  ],
  sources: ['private'],
  summary: 'private',
};
test('campaign is opt in, including on an ordinary TV receiver', () => {
  for (const search of ['', '?tv=1', '?campaign=0', '?pypsa=de']) {
    assert.deepEqual(createCampaignLayers({ search }), []);
  }
});
test('campaign keeps unlocated missions off the globe and omits evidence from geometry', () => {
  const list = [
    site,
    { ...site, lat: null, id: 'b', hex: [] },
    { ...site, lon: NaN, hex: [] },
  ];
  const features = campaignFeatures(list);
  assert.equal(features.length, 1);
  assert.equal(features[0].geometry.type, 'Polygon');
  assert.doesNotMatch(JSON.stringify(features), /private/);
  assert.deepEqual(campaignFeatures(list, 'model'), []);
});
test('current mission wins a shared hex without changing the mission order', () => {
  const list = [site, { ...site, kind: 'model', id: 'b' }];
  const features = campaignFeatures(list, 'all', 'b');
  assert.equal(features.length, 1);
  assert.equal(features[0].id, 'hex-b');
  assert.equal(features[0].properties['marker-color'], '#ffffff');
  assert.equal(list[0].id, 'a');
  assert.equal(campaignFeatures(list, 'project', 'b')[0].id, 'hex-a');
});
