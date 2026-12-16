import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FRAME_BUDGET_MS,
  createAdaptiveRatio,
  ratioLadder,
  rungFor,
} from './adaptiveResolution.js';

function drive(display = 3, { warmupMs = 0 } = {}) {
  const changes = [];
  let t = 0;
  const ratio = createAdaptiveRatio({
    display: () => display,
    onChange: (r) => changes.push(r),
    warmupMs,
  });
  const run = (ms, frames) => {
    for (let i = 0; i < frames; i++) ratio.frame((t += ms));
  };
  const gap = (ms) => (t += ms);
  return { ratio, changes, run, gap };
}

test('the ladder starts at the display’s ratio and steps 3, 2, 1.5, 1 below it', () => {
  assert.deepEqual(ratioLadder(3), [3, 2, 1.5, 1]);
  assert.deepEqual(ratioLadder(2.625), [2.625, 2, 1.5, 1]);
  assert.deepEqual(ratioLadder(1), [1]);
  assert.deepEqual(ratioLadder(undefined), [1]);
});

test('starts at the display’s ratio and holds it while frames are on time', () => {
  const { ratio, changes, run } = drive();
  assert.equal(ratio.ratio(), 3);
  run(FRAME_BUDGET_MS, 600);
  assert.equal(ratio.ratio(), 3);
  assert.deepEqual(changes, []);
});

test('a 1 s median over budget steps down one ratio a window, to 1 at most', () => {
  const { ratio, changes, run } = drive();
  run(40, 30); // 1.2 s at 25 fps
  assert.equal(ratio.ratio(), 2);
  run(40, 30);
  run(40, 30);
  run(40, 30);
  assert.deepEqual(changes, [2, 1.5, 1]);
  assert.equal(ratio.ratio(), 1);
});

test('vsync jitter around the budget is not slow', () => {
  const { ratio, run } = drive();
  for (let i = 0; i < 200; i++) run(i % 2 ? 15.9 : 17.4, 1);
  assert.equal(ratio.ratio(), 3);
});

test('idle gaps (drawn on demand) are not frame times', () => {
  const { ratio, run, gap } = drive();
  for (let i = 0; i < 100; i++) {
    gap(500);
    run(FRAME_BUDGET_MS, 1);
  }
  assert.equal(ratio.ratio(), 3);
});

test('on-time frames step back up after the hold; a step that runs slow again waits longer', () => {
  const { ratio, changes, run } = drive();
  run(40, 30);
  assert.equal(ratio.ratio(), 2);
  run(FRAME_BUDGET_MS, 60 * 2); // 2 s: still holding
  assert.equal(ratio.ratio(), 2);
  run(FRAME_BUDGET_MS, 60 * 2); // past the 3 s hold
  assert.equal(ratio.ratio(), 3);
  run(40, 30); // 3 is slow again: back to 2, and 3 now waits 6 s
  assert.equal(ratio.ratio(), 2);
  run(FRAME_BUDGET_MS, 60 * 4);
  assert.equal(ratio.ratio(), 2, 'still backing off');
  run(FRAME_BUDGET_MS, 60 * 3);
  assert.equal(ratio.ratio(), 3);
  assert.deepEqual(changes, [2, 3, 2, 3]);
});

test('startup frames (the warm-up) decide nothing', () => {
  const { ratio, run } = drive(3, { warmupMs: 5000 });
  run(80, 60); // 4.8 s of startup hitches
  assert.equal(ratio.ratio(), 3);
  run(40, 40); // past the warm-up and still slow: now it steps
  assert.equal(ratio.ratio(), 2);
});

test('a parked view snaps straight back to the display ratio after the hold', () => {
  const { ratio, changes, run, gap } = drive();
  run(40, 30);
  run(40, 30);
  assert.equal(ratio.ratio(), 1.5, 'stepped down while busy');
  gap(1000);
  run(FRAME_BUDGET_MS, 1);
  assert.equal(ratio.ratio(), 1.5, 'inside the hold');
  gap(3000);
  run(FRAME_BUDGET_MS, 1);
  assert.equal(ratio.ratio(), 3, 'one idle frame past the hold: native');
  assert.deepEqual(changes, [2, 1.5, 3]);
});

test('moving again after a snap steps down from native one step at a time', () => {
  const { ratio, changes, run, gap } = drive();
  run(40, 30);
  gap(4000);
  run(FRAME_BUDGET_MS, 1);
  assert.equal(ratio.ratio(), 3);
  run(40, 30);
  assert.equal(ratio.ratio(), 2);
  assert.deepEqual(changes, [2, 3, 2]);
});

test('a window needs enough frames to decide', () => {
  const { ratio, run, gap } = drive();
  for (let i = 0; i < 10; i++) {
    run(40, 2);
    gap(200);
  }
  assert.equal(ratio.ratio(), 3);
});

test('a slow active draw over 100 ms steps down; a long gap before a quick draw is idle headroom', () => {
  const display = 3;
  const changes = [];
  const ratio = createAdaptiveRatio({
    display: () => display,
    onChange: (r) => changes.push(r),
    warmupMs: 0,
  });
  let t = 0;
  // 150 ms a frame, each draw itself slow: load, not idleness.
  for (let i = 0; i < 30; i++) ratio.frame((t += 150), 140);
  assert.equal(ratio.ratio(), 1, 'a slow GPU drawing every tick drops to the rung 150 ms predicts');
  for (let i = 0; i < 30; i++) ratio.frame((t += 150), 140);
  assert.equal(ratio.ratio(), 1, 'and stays at the floor while it stays slow');
  // Without the draw time, the same long intervals read as idle gaps.
  const blind = createAdaptiveRatio({
    display: () => display,
    onChange: (r) => changes.push(r),
    warmupMs: 0,
  });
  for (let i = 0; i < 60; i++) blind.frame((t += 150));
  assert.equal(blind.ratio(), 3, 'no cpuMs: a long gap is still idle');
  // A parked view: long wall gap, quick draw, past the hold → native again.
  t += 4000;
  ratio.frame(t, 4);
  assert.equal(ratio.ratio(), 3, 'a genuine idle gap is headroom: back up');
  // One quick draw after a short hold does not count while inside the hold.
  for (let i = 0; i < 10; i++) ratio.frame((t += 150), 140);
  assert.equal(ratio.ratio(), 1);
  t += 500;
  ratio.frame(t, 4);
  assert.equal(ratio.ratio(), 1, 'idle inside the hold changes nothing');
});


test('a saturated GPU with a quick draw time still steps down while the camera moves, straight to the rung the median predicts', () => {
  const changes = [];
  const ratio = createAdaptiveRatio({
    display: () => 4,
    onChange: (r) => changes.push(r),
    warmupMs: 0,
  });
  let t = 0;
  // 8K on an L4: ~317 ms a frame, the draw call itself returns in 3 ms.
  ratio.frame((t += 4000), 3, false); // settled, then the drag starts
  for (let i = 0; i < 6; i++) ratio.frame((t += 317), 3, true);
  // 4 × sqrt(17.5 / 317) = 0.94: the bottom rung, not 4 → 3 → 2 → 1.5 → 1.
  assert.deepEqual(changes, [1]);
  assert.equal(ratio.ratio(), 1);
});

test('without camera motion the same long gaps stay idle (on-demand draws are not load)', () => {
  const ratio = createAdaptiveRatio({ display: () => 4, warmupMs: 0 });
  let t = 0;
  for (let i = 0; i < 60; i++) ratio.frame((t += 317), 3, false);
  assert.equal(ratio.ratio(), 4);
});

test('a parked view snaps back to native sharpness after a heavy ramp-down', () => {
  const ratio = createAdaptiveRatio({ display: () => 4, warmupMs: 0 });
  let t = 4000;
  ratio.frame(t, 3, false);
  for (let i = 0; i < 6; i++) ratio.frame((t += 317), 3, true);
  assert.equal(ratio.ratio(), 1);
  ratio.frame((t += 4000), 3, false);
  assert.equal(ratio.ratio(), 4, 'parked: native');
});

test('rungFor lands on the rung whose ratio² cost fits, never above the current', () => {
  const ladder = ratioLadder(4);
  assert.equal(rungFor(ladder, 0, 317, FRAME_BUDGET_MS), ladder.length - 1);
  // 2x the budget at 4: want 4 × sqrt(1.05/2) = 2.9 → 2.
  assert.equal(ladder[rungFor(ladder, 0, FRAME_BUDGET_MS * 2, FRAME_BUDGET_MS)], 2);
  assert.ok(rungFor(ladder, 1, FRAME_BUDGET_MS * 5, FRAME_BUDGET_MS) > 1);
});

test("engage drops a 33 M-pixel view to the floor at once, and leaves a 2 M one alone", () => {
  const big = createAdaptiveRatio({ display: () => 4 });
  assert.equal(big.engage(1000, 7680 * 4320), true);
  assert.equal(big.ratio(), 1);
  assert.equal(big.engage(1100, 7680 * 4320), false, "already down");
  const small = createAdaptiveRatio({ display: () => 2 });
  assert.equal(small.engage(1000, 1920 * 1080), false);
  assert.equal(small.ratio(), 2);
});

test("settle() restores native ratio immediately and resets the run so the restored frame is never mistaken for load", () => {
  const changes = [];
  const ratio = createAdaptiveRatio({
    display: () => 4,
    onChange: (r) => changes.push(r),
    warmupMs: 0,
  });
  assert.equal(ratio.engage(1000, 7680 * 4320), true);
  assert.equal(ratio.ratio(), 1);
  // Sustained 60 FPS motion past UP_HOLD_MS keeps the engaged floor rung while moving.
  let t = 1000;
  for (let i = 0; i < 240; i++) {
    t += 16.7;
    ratio.frame(t, 5, true);
  }
  assert.equal(ratio.ratio(), 1, "stays on floor rung while moving after engage()");
  // Settle restores native 4x immediately without waiting for another postRender.
  t += 450;
  assert.equal(ratio.settle(t), true);
  assert.equal(ratio.ratio(), 4);
  assert.equal(ratio.settle(t + 10), false, "already native");
  // The single restored 8K frame (even with a 65 ms resize/draw cost) does not step back down.
  ratio.frame(t + 300, 65, false);
  assert.equal(ratio.ratio(), 4);
  assert.deepEqual(changes, [1, 4]);
});
