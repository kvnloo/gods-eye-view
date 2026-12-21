import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GOLDEN,
  LOD_BASELINE,
  LOD_POLICY,
  lodDecision,
  simulateStall,
} from './lodPrefetchPolicy.js';

// float64 golden vectors come from the numpy reference in usaciv_lod_jax.py.
test('simulateStall matches the numpy golden vectors (policy and baseline)', () => {
  assert.ok(GOLDEN.length >= 4);
  for (const g of GOLDEN) {
    for (const [label, policy, expect] of [
      ['policy', LOD_POLICY, g.expect_policy],
      ['baseline', LOD_BASELINE, g.expect_baseline],
    ]) {
      const got = simulateStall(g.frames, policy);
      for (const key of Object.keys(expect)) {
        const tol = 1e-6 * Math.max(1, Math.abs(expect[key]));
        assert.ok(Math.abs(got[key] - expect[key]) <= tol, `${g.kind}/${label}/${key}: ${got[key]} vs ${expect[key]}`);
      }
    }
  }
});

test('policy cuts held-out stall vs baseline on every golden trajectory', () => {
  for (const g of GOLDEN) {
    assert.ok(simulateStall(g.frames, LOD_POLICY).stall_ms_per_frame < simulateStall(g.frames, LOD_BASELINE).stall_ms_per_frame, g.kind);
  }
});

test('lodDecision: parked camera prefetches nothing ahead; hysteresis holds the level', () => {
  const d = lodDecision({ height: 1000 });
  assert.equal(d.prefetchOffset.x, 0);
  assert.equal(d.prefetchOffset.y, 0);
  assert.ok(d.requestRadius > d.visibleRadius);
  const held = lodDecision({ height: 1000 * 0.99, prevLevel: d.level }, LOD_POLICY);
  assert.equal(held.level, d.level);
  const moving = lodDecision({ height: 1000, vx: 100, vy: 0 });
  assert.ok(moving.prefetchOffset.x > 0 && moving.requestRadius > d.requestRadius);
});
