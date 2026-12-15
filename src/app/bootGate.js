// A gate that keeps optional, heavy start-up work (the EGM96 grid, the cities
// pack) off the cold-boot network until the loading cover is gone. It is OPEN
// by default: only the standalone entry closes it, so a test or a host that
// calls the gated readers directly never waits. Release is idempotent, so the
// cover, the idle callback and the safety timer may all try it.
let closed = false;
let waiters = [];

/** Whether gated work may start now. */
export function isBootGateOpen() {
  return !closed;
}

/** Close the gate until {@link releaseBootGate}. */
export function holdBootGate() {
  closed = true;
}

/** Open the gate and wake everything waiting on it. */
export function releaseBootGate() {
  closed = false;
  const open = waiters;
  waiters = [];
  for (const resolve of open) resolve();
}

/** Resolves once the gate is open (immediately when it already is). */
export function whenBootGateOpen() {
  if (!closed) return Promise.resolve();
  return new Promise((resolve) => waiters.push(resolve));
}
