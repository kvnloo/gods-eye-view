import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import {
  GOLDEN,
  LOD_BASELINE,
  LOD_POLICY,
  lodDecision,
  simulateStall,
} from './lodPrefetchPolicy.js';

// The shipped policy must reproduce the float64 numpy reference it was exported with.
test('lodPrefetchPolicy.js matches its float64 golden vectors for every camera regime', () => {
  assert.deepEqual(GOLDEN.map((g) => g.kind).sort(), [
    'fly_to',
    'orbit',
    'pan_sweep',
    'zoom_dive',
  ]);
  for (const g of GOLDEN) {
    for (const [policy, want] of [
      [LOD_POLICY, g.expect_policy],
      [LOD_BASELINE, g.expect_baseline],
    ]) {
      const got = simulateStall(g.frames, policy);
      for (const [k, v] of Object.entries(want))
        assert.ok(
          Math.abs(got[k] - v) <= 1e-6 * Math.max(1, Math.abs(v)),
          `${g.kind} ${k}: ${got[k]} vs ${v}`,
        );
    }
  }
});

test('lodDecision holds level within hysteresis and widens the request footprint with speed', () => {
  const still = lodDecision({ height: 1000 });
  const moving = lodDecision({ height: 1000, vx: 100, vy: 0 });
  assert.ok(moving.requestRadius >= still.requestRadius);
  const held = lodDecision({
    height: 1000,
    prevLevel: still.level + LOD_POLICY.hysteresis / 2,
  });
  assert.equal(held.level, still.level + LOD_POLICY.hysteresis / 2);
});

test('the opt-in policy uses the verified four-chip Stage 1 parameters', () => {
  const receipt = new URL(
    '../../../octave_work/tpu/results-stage1/usaciv_lod_receipt.json',
    import.meta.url,
  );
  const { lod } = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.deepEqual(LOD_POLICY, lod.best_policy);
});
