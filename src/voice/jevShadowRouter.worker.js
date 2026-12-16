/**
 * Module worker for the JEV shadow router: tokenizes and runs the INT8 ONNX
 * model off the main thread. Vite emits this worker (and onnxruntime-web) as
 * a separate chunk, so pages that never enable `?jevShadow=1` pay nothing.
 */
import * as ort from 'onnxruntime-web/wasm';
import {
  createWordPiece,
  JEV_MAX_LEN,
  JEV_MODEL_MANIFEST,
  verifyJevAsset,
} from './jevShadowRouter.js';

// Must match the onnxruntime-web version pinned in package.json.
const ORT_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';

let session = null;
let tokenizer = null;
const backlog = [];

async function init(modelUrl, revision) {
  if (revision && revision !== JEV_MODEL_MANIFEST.revision) {
    throw new Error('Unknown JEV model revision');
  }
  async function load(name) {
    const response = await fetch(`${modelUrl}/${name}`);
    if (!response.ok) throw new Error(`Unable to fetch JEV asset: ${name}`);
    const bytes = await response.arrayBuffer();
    if (revision)
      await verifyJevAsset(bytes, JEV_MODEL_MANIFEST.files[name], name);
    return bytes;
  }
  // The ~10 MB .wasm binary comes from the CDN build matching the pinned package version.
  ort.env.wasm.wasmPaths = ORT_BASE;
  ort.env.wasm.numThreads = 1;
  const [model, vocab, calibrationBytes] = await Promise.all([
    load('jev_router.int8.onnx'),
    load('vocab.txt'),
    load('calibration.json'),
  ]);
  const decoder = new TextDecoder();
  const calibration = JSON.parse(decoder.decode(calibrationBytes));
  tokenizer = createWordPiece(decoder.decode(vocab));
  session = await ort.InferenceSession.create(model, {
    executionProviders: ['wasm'],
  });
  postMessage({
    type: 'ready',
    calibration: {
      temperature: calibration.temperature,
      tau_direct: calibration.tau_direct,
      tau_any: calibration.tau_any,
    },
  });
  backlog.splice(0).forEach(classify);
}

async function classify({ id, input }) {
  if (!session) return backlog.push({ id, input });
  const t0 = performance.now();
  const { ids, mask } = tokenizer.encode(input, JEV_MAX_LEN);
  const dims = [1, ids.length];
  const out = await session.run({
    input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), dims),
    attention_mask: new ort.Tensor(
      'int64',
      BigInt64Array.from(mask, BigInt),
      dims,
    ),
  });
  postMessage({
    type: 'result',
    id,
    logits: Array.from(out.logits.data),
    ms: performance.now() - t0,
  });
}

self.onmessage = ({ data }) => {
  if (data?.type === 'init') {
    init(data.modelUrl, data.revision).catch((error) =>
      postMessage({ type: 'error', message: String(error?.message ?? error) }),
    );
  } else if (data?.type === 'classify') {
    classify(data).catch((error) =>
      postMessage({
        type: 'error',
        id: data.id,
        message: String(error?.message ?? error),
      }),
    );
  }
};
