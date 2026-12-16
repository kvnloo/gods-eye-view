import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  checkProvenance,
  humReliefEnabled,
  mountHumReliefLens,
  HUM_RELIEF_BADGE_ID,
  reliefLensGeoJson,
  renderHumReliefBadge,
  sha256Hex,
  synergyReceiptBlock,
  toSynergyTaskReceipt,
} from './humReliefLens.js';

const dir = new URL('../../public/hum-relief/', import.meta.url);
const policyText = readFileSync(new URL('relief_policy_v1.json', dir), 'utf8');
const bundleText = readFileSync(new URL('claim_bundle.v1.json', dir), 'utf8');
const policy = JSON.parse(policyText);
const bundle = JSON.parse(bundleText);
const policySha = createHash('sha256').update(policyText).digest('hex');
const clone = (x) => JSON.parse(JSON.stringify(x));

test('the lens is off unless ?humRelief=1', () => {
  assert.equal(humReliefEnabled('?humRelief=1'), true);
  assert.equal(humReliefEnabled('?lat=1&humRelief=1'), true);
  for (const s of [
    '',
    '?humRelief=0',
    '?humRelief=true',
    '?humrelief=1',
    null,
  ]) {
    assert.equal(humReliefEnabled(s), false, String(s));
  }
});

test('shipped policy is compact and its hash is in the shipped bundle', () => {
  assert.ok(Buffer.byteLength(policyText) < 200_000);
  assert.deepEqual(checkProvenance(bundle, policySha), {
    ok: true,
    problems: [],
  });
});

test('every feature is tagged L4 model output, never a field observation', () => {
  const fc = reliefLensGeoJson(policy);
  assert.equal(fc.type, 'FeatureCollection');
  const kinds = new Set(fc.features.map((f) => f.properties.kind));
  assert.deepEqual([...kinds].sort(), ['depot', 'hazard', 'route', 'zone']);
  for (const f of fc.features) {
    assert.equal(f.properties.stratum, 'L4');
    assert.equal(f.properties.stage0_tag, 'L0/synthetic');
    assert.equal(f.properties.field_observation, false);
  }
  const theaters = new Set(fc.features.map((f) => f.properties.theater));
  assert.deepEqual([...theaters].sort(), ['darfur', 'harvey', 'rasuwa']);
});

test('routes follow the road path in [lon, lat] order', () => {
  const [key, th] = Object.entries(policy.theaters)[0];
  const fc = reliefLensGeoJson(policy);
  const route = fc.features.find(
    (f) => f.properties.kind === 'route' && f.properties.theater === key,
  );
  const src = th.routes[0];
  const start = (
    src.path?.length >= 2
      ? src.path
      : [[th.depots[src.d].lat, th.depots[src.d].lon]]
  )[0];
  assert.deepEqual(route.geometry.coordinates[0], [start[1], start[0]]);
  for (const [lon, lat] of route.geometry.coordinates) {
    assert.ok(Math.abs(lat) <= 90 && Math.abs(lon) <= 180);
  }
});

test('Harvey keeps its FEMA agency shell; Rasuwa is an echo-loop', () => {
  const per = bundle.independence.per_theater;
  assert.equal(per.harvey.independence.statusCode, 'single-umwelt');
  assert.equal(per.rasuwa.independence.statusCode, 'echo-loop');
  assert.equal(bundle.independence.result.canTriangulate, false);
});

test('provenance refuses tampering and epistemic promotion', () => {
  assert.deepEqual(checkProvenance(bundle, '0'.repeat(64)).problems, [
    'policy hash not in bundle',
  ]);
  const promoted = clone(bundle);
  promoted.strata.layers.L0.entries.push({ kind: 'tpu_policy' });
  assert.match(
    checkProvenance(promoted, policySha).problems.join(),
    /L0 must stay empty/,
  );
  const field = clone(bundle);
  field.claims[0].epistemic.field_observation = true;
  assert.match(
    checkProvenance(field, policySha).problems.join(),
    /field_observation=false/,
  );
  const lowered = clone(bundle);
  lowered.layer = 'L0';
  assert.match(
    checkProvenance(lowered, policySha).problems.join(),
    /must be L4/,
  );
});

test('synergy-tasks receipt carries the required keys and the epistemic limits', () => {
  const receipt = toSynergyTaskReceipt(bundle, {
    issue: 7,
    baseRevision: 'a'.repeat(40),
    headRevision: 'b'.repeat(40),
    changedFiles: ['src/data/humReliefLens.js'],
    tests: {
      red: 'n/a: data export',
      green: 'node --test humReliefLens.test.mjs',
    },
    aiAssistance: 'hermes run; human reviewed before submission: pending',
  });
  for (const k of [
    'issue',
    'base_revision',
    'head_revision',
    'changed_files',
    'ai_assistance',
  ]) {
    assert.ok(k in receipt, k);
  }
  assert.ok(receipt.tests.red && receipt.tests.green);
  assert.ok(receipt.runtime_evidence.some((e) => e.includes(policySha)));
  assert.ok(
    receipt.runtime_evidence.includes('float64_constraint_violations=0'),
  );
  assert.ok(
    receipt.limitations.some((l) => l.includes('no field observation')),
  );
  const block = synergyReceiptBlock(receipt);
  assert.match(block, /^```yaml\n# verified-oss-loop receipt\nissue: 7\n/);
  assert.match(block, /\n {2}red: "n\/a: data export"/);
  assert.throws(() => toSynergyTaskReceipt(bundle, { issue: 7 }), /required/);
});

function fakeFetch(files) {
  return async (url) => {
    const name = String(url).split('/').pop();
    return name in files
      ? { ok: true, status: 200, text: async () => files[name] }
      : { ok: false, status: 404, text: async () => '' };
  };
}

test('mount imports one verified GeoJSON file and refuses a tampered policy', async () => {
  assert.equal(await sha256Hex(policyText, webcrypto.subtle), policySha);
  const imported = [];
  const handle = {
    importFiles: async (files) => (imported.push(...files), ['ok']),
  };
  const out = await mountHumReliefLens(handle, {
    fetchImpl: fakeFetch({
      'relief_policy_v1.json': policyText,
      'claim_bundle.v1.json': bundleText,
    }),
    subtle: webcrypto.subtle,
  });
  assert.deepEqual(out, { imported: ['ok'] });
  assert.equal(imported.length, 1);
  assert.equal(imported[0].name, 'hum_relief_lens.geojson');
  const fc = JSON.parse(await imported[0].text());
  assert.equal(fc.features.length, reliefLensGeoJson(policy).features.length);

  const tampered = await mountHumReliefLens(handle, {
    fetchImpl: fakeFetch({
      'relief_policy_v1.json': policyText.replace('"Dhunche', '"Dhunchx'),
      'claim_bundle.v1.json': bundleText,
    }),
    subtle: webcrypto.subtle,
  });
  assert.deepEqual(tampered, { refused: ['policy hash not in bundle'] });
  assert.equal(imported.length, 1);
});

test('renderHumReliefBadge creates a visible L4 / L0-synthetic epistemic badge', () => {
  const appended = [];
  const attrs = {};
  const fakeEl = {
    id: '',
    dataset: {},
    style: { cssText: '' },
    textContent: '',
    setAttribute(k, v) {
      attrs[k] = v;
    },
    remove() {},
  };
  const fakeDoc = {
    getElementById: () => null,
    createElement: () => fakeEl,
    body: {
      appendChild(el) {
        appended.push(el);
      },
    },
  };
  const badge = renderHumReliefBadge(policy, bundle, policySha, fakeDoc);
  assert.equal(badge, fakeEl);
  assert.equal(appended.length, 1);
  assert.equal(badge.id, HUM_RELIEF_BADGE_ID);
  assert.equal(badge.dataset.stratum, 'L4');
  assert.equal(badge.dataset.stage0Tag, 'L0/synthetic');
  assert.equal(badge.dataset.fieldObservation, 'false');
  assert.equal(attrs.role, 'status');
  assert.match(badge.textContent, /L0\/synthetic/);
  assert.match(badge.textContent, /NO FIELD OBS/);
});
