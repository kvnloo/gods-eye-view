/**
 * @module render/cesium/adaptiveResolution
 * @description The scene's pixel ratio at the display's own (a 3x phone
 * draws 3 drawing-buffer pixels per CSS pixel), stepped down while frames
 * run over budget and back up once they have room.
 *
 * Every drawn frame is timed from the one before it. Gaps longer than
 * `GAP_MS` are the idle loop drawing on demand, not load, and start a new
 * run, unless the frame's own draw (`cpuMs`, the tick start to the end of
 * the draw) ran over `budgetMs × SLOW`: a slow GPU or a heavy scene drawing
 * every tick at over 100 ms a frame is load, so that interval is a frame
 * time (the slowest kind) and the run goes on. An idle draw is quick; only
 * the wall gap before it is long. A GPU-bound frame can also report a tiny
 * `cpuMs` (the draw is only submitted; the wait lands in the next tick), so
 * a frame drawn while the camera is `moving` (it changed since the last
 * drawn frame) within `LOAD_GAP_MAX_MS` of the one before is load too: a
 * parked view's on-demand draws do not move the camera.
 * Once a second (`windowMs`), with at least `MIN_SAMPLES` frames in the
 * window, the median frame time decides:
 *
 * - over `budgetMs × SLOW` (one missed vsync in five at 60 Hz): one step
 *   down the ladder (3 → 2 → 1.5 → 1, from the display's ratio down);
 * - at or under `budgetMs × ROOM` for `upHoldMs` since the last change: one
 *   step back up. A step up that runs slow again doubles the wait before the
 *   next try at that ratio (up to `MAX_HOLD_MS`), so a scene at the edge
 *   does not flip between two ratios every few seconds.
 *
 * Frames far over budget (median over `budgetMs × HEAVY`) decide at once
 * on `HEAVY_SAMPLES` frames, not a second's worth: at 300 ms a frame the
 * 20-sample window is 6 s, longer than the whole motion. Fill cost scales
 * with the pixel count, ratio², so the step lands on the ladder rung that
 * the measured median predicts fits the budget, not one rung per window.
 *
 * A vsync-locked loop cannot run faster than the display, so "room" is
 * "on time", not "well under": the next step is tried and kept or backed
 * off by what it measures. An idle loop (one frame after a gap) is a
 * settled view: once `upHoldMs` has passed since the last change, the next
 * frame drawn after a gap snaps straight back to the display's own ratio,
 * so a parked view is drawn sharp at once instead of climbing one step per
 * hold from the ratio its busiest second picked. The
 * first `WARMUP_MS` after the first frame (startup: shader compiles, tile
 * parsing) decide nothing. The controller is pure: time comes in through
 * `frame(t)`, the ratio goes out through `onChange`.
 */

/** Pixel ratios tried below the display's, highest first. */
export const RATIO_STEPS = Object.freeze([3, 2, 1.5, 1]);
/** One frame at 60 fps, ms. */
export const FRAME_BUDGET_MS = 1000 / 60;
/** Above this interval between drawn frames the loop was idle, ms. */
export const GAP_MS = 100;
/** A long gap with the camera moving is load, not idle, up to this long, ms. */
export const LOAD_GAP_MAX_MS = 800;
/** Frames a window needs before it decides anything. */
export const MIN_SAMPLES = 20;
/** Median over budget × SLOW steps down (vsync jitter stays under it). */
export const SLOW = 1.2;
/** Median at or under budget × ROOM counts as on time. */
export const ROOM = 1.05;
/** Median over budget × HEAVY decides on `HEAVY_SAMPLES`, not a window. */
export const HEAVY = 4;
export const HEAVY_SAMPLES = 3;
export const UP_HOLD_MS = 3000;
export const MAX_HOLD_MS = 60000;
export const WARMUP_MS = 5000;
/**
 * A view this many backing pixels or more cannot hold 60 FPS while it moves
 * (8K is 33 M; the Spot L4 draws it at ~300 ms), so the first input drops it
 * to the floor rung at once instead of waiting for slow frames to prove it.
 */
export const MOTION_PIXEL_LIMIT = 16e6;

/** The ladder for a display ratio: the display's own, then each step below. */
export function ratioLadder(display, steps = RATIO_STEPS) {
  const top = Number.isFinite(display) && display > 0 ? display : 1;
  return [top, ...steps.filter((r) => r < top)];
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * The ladder index that a median of `medianMs` at `ladder[from]` predicts
 * fits `budgetMs`: the first rung whose ratio² scaled cost is under it, the
 * last rung when none is. Always at least one step below `from`.
 */
export function rungFor(ladder, from, medianMs, budgetMs) {
  const want = ladder[from] * Math.sqrt((budgetMs * ROOM) / medianMs);
  for (let i = from + 1; i < ladder.length; i++)
    if (ladder[i] <= want) return i;
  return ladder.length - 1;
}

/**
 * @param {{
 *   display?: () => number,
 *   onChange?: (ratio: number, why: {medianMs: number, from: number}) => void,
 *   budgetMs?: number,
 *   windowMs?: number,
 *   upHoldMs?: number,
 *   steps?: readonly number[],
 * }} [options] `display` is the device's pixel ratio (`devicePixelRatio`).
 */
export function createAdaptiveRatio({
  display = () => globalThis.devicePixelRatio || 1,
  onChange = () => {},
  budgetMs = FRAME_BUDGET_MS,
  windowMs = 1000,
  upHoldMs = UP_HOLD_MS,
  warmupMs = WARMUP_MS,
  steps = RATIO_STEPS,
} = {}) {
  let firstFrame = null;
  let shownDisplay = display();
  let ladder = ratioLadder(shownDisplay, steps);
  let index = 0;
  let last = null;
  let windowStart = null;
  let samples = [];
  let changedAt = -Infinity;
  /** Ratio → wait before trying it again after it ran slow, ms. */
  const holdFor = new Map();
  let lastMedian = null;
  let engaged = false;

  function setIndex(next, t, medianMs) {
    const from = ladder[index];
    index = next;
    if (next === 0) engaged = false;
    changedAt = t;
    samples = [];
    windowStart = t;
    onChange(ladder[index], { medianMs, from });
  }

  /** One step up once the ratio above has waited out its hold. */
  function tryUp(t, medianMs) {
    if (index === 0) return false;
    const wait = holdFor.get(ladder[index - 1]) ?? upHoldMs;
    if (t - changedAt < wait) return false;
    setIndex(index - 1, t, medianMs);
    return true;
  }

  /** A settled view: straight back to the display's ratio after the hold. */
  function snapUp(t, medianMs) {
    if (index === 0 || t - changedAt < upHoldMs) return false;
    setIndex(0, t, medianMs);
    return true;
  }

  function stepDown(t, m) {
    // The ratio just tried waits longer before its next try.
    const ratio = ladder[index];
    holdFor.set(
      ratio,
      Math.min(MAX_HOLD_MS, (holdFor.get(ratio) ?? upHoldMs / 2) * 2),
    );
    const heavy = m > budgetMs * HEAVY;
    setIndex(heavy ? rungFor(ladder, index, m, budgetMs) : index + 1, t, m);
  }

  function decide(t, moving = false) {
    if (samples.length < MIN_SAMPLES) return;
    const m = median(samples);
    lastMedian = m;
    samples = [];
    windowStart = t;
    if (m > budgetMs * SLOW && index < ladder.length - 1) stepDown(t, m);
    else if (m <= budgetMs * ROOM && !(engaged && moving)) tryUp(t, m);
  }

  /** Frames this far over budget do not wait for a full window. */
  function decideHeavy(t) {
    if (samples.length < HEAVY_SAMPLES || index >= ladder.length - 1)
      return false;
    const m = median(samples);
    if (m <= budgetMs * HEAVY) return false;
    lastMedian = m;
    stepDown(t, m);
    return true;
  }

  return {
    /** The ratio to draw at now. */
    ratio: () => ladder[index],
    /** The latest decided window's median frame time, ms (null before). */
    medianMs: () => lastMedian,
    /**
     * A frame was drawn at `t` ms (performance.now()). `cpuMs` is how long
     * that frame's own draw took, when known: a long gap before a frame
     * that drew slowly is load, not idleness.
     */
    frame(t, cpuMs, moving = false) {
      const d = display();
      if (d !== shownDisplay) {
        // Moved to another screen: start again at its ratio.
        shownDisplay = d;
        ladder = ratioLadder(d, steps);
        holdFor.clear();
        last = null;
        setIndex(0, t, lastMedian ?? 0);
        return;
      }
      firstFrame ??= t;
      const gap = last === null ? 0 : t - last;
      const longGap = gap > GAP_MS;
      const activeSlow =
        longGap &&
        ((Number.isFinite(cpuMs) && cpuMs > budgetMs * SLOW) ||
          (moving && gap <= LOAD_GAP_MAX_MS));
      if (last === null || (longGap && !activeSlow)) {
        // Idle: the view settled, so it is drawn at the display's ratio.
        if (last !== null && !moving) snapUp(t, lastMedian ?? 0);
        last = t;
        windowStart = t;
        samples = [];
        return;
      }
      samples.push(gap);
      last = t;
      if (t - firstFrame < warmupMs) {
        samples = [];
        windowStart = t;
        return;
      }
      if (decideHeavy(t)) return;
      if (t - windowStart >= windowMs) decide(t, moving);
    },
    /**
     * The user started moving the view at `t`, with `pixels` on the canvas.
     * A canvas past MOTION_PIXEL_LIMIT drops to the floor rung now; any
     * smaller one is left to the measured frames. True when it stepped.
     */
    engage(t, pixels) {
      if (index !== 0 || ladder.length < 2 || !(pixels >= MOTION_PIXEL_LIMIT))
        return false;
      engaged = true;
      setIndex(ladder.length - 1, t, lastMedian ?? 0);
      return true;
    },
    /**
     * The view has genuinely come to rest (no navigation input and camera at
     * rest): snap straight back to the display's own ratio and reset the frame
     * run so the single restored frame is never mistaken for sustained load.
     * Returns true when the ratio stepped back up.
     */
    settle(t) {
      if (index === 0) return false;
      last = null;
      setIndex(0, t, lastMedian ?? 0);
      return true;
    },
    /** Forget the run (the loop went idle or the setting changed). */
    reset() {
      last = null;
      samples = [];
      windowStart = null;
      engaged = false;
    },
  };
}
