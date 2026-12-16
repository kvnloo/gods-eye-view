/**
 * @module workers/computePool
 * @description Runs `kernels` (workers/kernels.js) on a small pool of module
 * workers, handing typed arrays over by transfer so the main thread pays for
 * neither the compute nor a structured-clone copy. Without `Worker` (tests,
 * old hosts) a call runs the same kernel inline, so callers need no fallback
 * of their own. A worker that errors fails its in-flight calls and is
 * replaced on the next call.
 */
import { kernels } from './kernels.js';

const defaultWorker = () =>
  new Worker(new URL('./compute.worker.js', import.meta.url), {
    type: 'module',
  });

const defaultSize = () =>
  Math.max(
    1,
    Math.min(4, (globalThis.navigator?.hardwareConcurrency ?? 4) - 1),
  );

/**
 * @param {object} [options]
 * @param {(() => Worker) | null} [options.createWorker] `null` runs inline
 * @param {number} [options.size] workers kept
 */
export function createComputePool({
  createWorker = typeof Worker === 'function' ? defaultWorker : null,
  size = defaultSize(),
} = {}) {
  /** @type {{ worker: Worker, pending: Map<number, object> }[]} */
  const slots = [];
  let nextId = 1;
  let next = 0;

  const fail = (slot, error) => {
    const at = slots.indexOf(slot);
    if (at >= 0) slots.splice(at, 1);
    slot.worker.onmessage = null;
    slot.worker.onerror = null;
    slot.worker.terminate();
    for (const entry of slot.pending.values()) entry.reject(error);
    slot.pending.clear();
  };

  const spawn = () => {
    const slot = { worker: createWorker(), pending: new Map() };
    slot.worker.onmessage = ({ data }) => {
      const entry = slot.pending.get(data.id);
      if (!entry) return;
      slot.pending.delete(data.id);
      if (data.ok) entry.resolve(data.result);
      else entry.reject(new Error(data.error));
    };
    slot.worker.onerror = (event) =>
      fail(slot, new Error(event?.message || 'compute worker failed'));
    slots.push(slot);
    return slot;
  };

  const pick = () =>
    slots.length < size ? spawn() : slots[next++ % slots.length];

  return {
    /**
     * @param {keyof typeof kernels} kernel
     * @param {object} payload
     * @param {Transferable[]} [transfer] buffers of `payload` to hand over
     */
    run(kernel, payload, transfer = []) {
      if (!createWorker) {
        try {
          return Promise.resolve(kernels[kernel](payload).result);
        } catch (error) {
          return Promise.reject(error);
        }
      }
      return new Promise((resolve, reject) => {
        const slot = pick();
        const id = nextId++;
        slot.pending.set(id, { resolve, reject });
        try {
          slot.worker.postMessage({ id, kernel, payload }, transfer);
        } catch (error) {
          slot.pending.delete(id);
          reject(error);
        }
      });
    },
    close() {
      for (const slot of [...slots])
        fail(slot, new Error('compute pool closed'));
    },
  };
}

let shared = null;
/** The page's one pool, started on first use. */
export const computePool = () => (shared ??= createComputePool());
