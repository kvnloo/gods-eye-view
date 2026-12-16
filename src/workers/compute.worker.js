import { kernels } from './kernels.js';

/** One request `{ id, kernel, payload }`, answered `{ id, ok, result | error }`. */
self.onmessage = ({ data: { id, kernel, payload } }) => {
  try {
    const run = kernels[kernel];
    if (!run) throw new Error(`unknown kernel ${kernel}`);
    const { result, transfer = [] } = run(payload);
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: error?.message || String(error),
    });
  }
};
