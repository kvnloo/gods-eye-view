// Warm-latency bench for the INT8 JEV router in onnxruntime-web (WASM, 1 thread), batch 1.
// Uses the same WordPiece tokenizer as the browser worker (src/voice/jevShadowRouter.js).
//   node bench_ortweb.mjs <model.onnx> <vocab.txt> <gev-root> [runs=200] [warmup=20]
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const [model, vocab, gevRoot, runsArg, warmArg] = process.argv.slice(2);
const runs = Number(runsArg ?? 200);
const warmup = Number(warmArg ?? 20);
const require = createRequire(import.meta.url);
const ort = require('onnxruntime-web');
ort.env.wasm.numThreads = 1;
const { createWordPiece, jevInput, JEV_MAX_LEN } = await import(
  pathToFileURL(`${gevRoot}/src/voice/jevShadowRouter.js`).href
);

const wp = createWordPiece(readFileSync(vocab, 'utf8'));
const session = await ort.InferenceSession.create(readFileSync(model), {
  executionProviders: ['wasm'],
});
const utterances = [
  'fly to tokyo', 'have scout research floods in lagos', 'how many ships are near rotterdam',
  'delete everything', 'lol same', 'move the depot to cairo', 'turn on the wildfire layer',
];
const runOnce = async (text) => {
  const t0 = performance.now();
  const { ids, mask } = wp.encode(jevInput(text), JEV_MAX_LEN);
  const dims = [1, ids.length];
  const out = await session.run({
    input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), dims),
    attention_mask: new ort.Tensor('int64', BigInt64Array.from(mask, BigInt), dims),
  });
  if (out.logits.data.length !== 6) throw new Error('bad logits shape');
  return performance.now() - t0;
};
for (let i = 0; i < warmup; i++) await runOnce(utterances[i % utterances.length]);
const ms = [];
for (let i = 0; i < runs; i++) ms.push(await runOnce(utterances[i % utterances.length]));
ms.sort((a, b) => a - b);
const q = (p) => ms[Math.min(ms.length - 1, Math.floor(p * ms.length))];
const result = {
  schema: 'gev.jev.latency.v1',
  runtime: `onnxruntime-web ${ort.env.versions?.web ?? 'unknown'} wasm 1 thread`,
  node: process.version,
  runs, warmup, seq_len: JEV_MAX_LEN, batch: 1,
  includes: 'tokenize + session.run',
  p50_ms: +q(0.5).toFixed(3), p90_ms: +q(0.9).toFixed(3), p99_ms: +q(0.99).toFixed(3),
  gate_p50_lt_250ms: q(0.5) < 250,
};
console.log(JSON.stringify(result));
if (process.argv[7]) writeFileSync(process.argv[7], JSON.stringify(result, null, 1));
