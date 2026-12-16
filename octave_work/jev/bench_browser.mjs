// Run in Boat: node octave_work/jev/bench_browser.mjs model.onnx vocab.txt receipt.json
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import puppeteer from 'puppeteer';

const [modelPath, vocabPath, receiptPath] = process.argv.slice(2);
if (!modelPath || !vocabPath || !receiptPath) {
  throw new Error('Expected model.onnx, vocab.txt, and receipt.json paths');
}
const root = resolve(import.meta.dirname, '../..');
const dist = resolve(root, 'node_modules/onnxruntime-web/dist');
const model = await readFile(modelPath);
const files = new Map([
  ['/model.onnx', [model, 'application/octet-stream']],
  ['/vocab.txt', [await readFile(vocabPath), 'text/plain']],
  ['/', ['<!doctype html><title>JEV browser benchmark</title>', 'text/html']],
]);

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    let file = files.get(path);
    if (
      path.startsWith('/src/voice/') &&
      /^\/src\/voice\/[\w.-]+\.js$/.test(path)
    ) {
      file = [await readFile(resolve(root, path.slice(1))), 'text/javascript'];
    }
    if (/^\/ort[\w.-]+\.(mjs|wasm)$/.test(path)) {
      file = [
        await readFile(resolve(dist, path.slice(1))),
        path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript',
      ];
    }
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': file[1] }).end(file[0]);
  } catch {
    res.writeHead(500).end();
  }
});

await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
let browser;
try {
  browser = await puppeteer.launch({
    executablePath:
      process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/google-chrome',
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const result = await page.evaluate(async () => {
    const ort = await import('/ort.wasm.min.mjs');
    const { createWordPiece, jevInput, JEV_MAX_LEN } =
      await import('/src/voice/jevShadowRouter.js');
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = location.origin + '/';
    const [weights, vocab] = await Promise.all([
      fetch('/model.onnx').then((r) => r.arrayBuffer()),
      fetch('/vocab.txt').then((r) => r.text()),
    ]);
    const tokenizer = createWordPiece(vocab);
    const session = await ort.InferenceSession.create(weights, {
      executionProviders: ['wasm'],
    });
    const examples = [
      'fly to tokyo',
      'have scout research floods in lagos',
      'how many ships are near rotterdam',
      'delete everything',
      'lol same',
      'move the depot to cairo',
      'turn on the wildfire layer',
    ];
    const warmup = 20;
    const runs = 200;
    const times = [];
    for (let i = 0; i < warmup + runs; i++) {
      const start = performance.now();
      const { ids, mask } = tokenizer.encode(
        jevInput(examples[i % examples.length]),
        JEV_MAX_LEN,
      );
      const dims = [1, ids.length];
      const { logits } = await session.run({
        input_ids: new ort.Tensor(
          'int64',
          BigInt64Array.from(ids, BigInt),
          dims,
        ),
        attention_mask: new ort.Tensor(
          'int64',
          BigInt64Array.from(mask, BigInt),
          dims,
        ),
      });
      if (logits.data.length !== 6 || !logits.data.every(Number.isFinite)) {
        throw new Error('Invalid router output from Chromium WASM');
      }
      if (i >= warmup) times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const quantile = (p) => times[Math.ceil(p * runs) - 1];
    return {
      schema: 'gev.jev.browser-latency.v1',
      runtime: `onnxruntime-web ${ort.env.versions.web} wasm`,
      threads: 1,
      batch: 1,
      runs,
      warmup,
      sequence_length: JEV_MAX_LEN,
      includes: 'tokenize + session.run',
      p50_ms: +quantile(0.5).toFixed(3),
      p99_ms: +quantile(0.99).toFixed(3),
      gate_p50_lt_250ms: quantile(0.5) < 250,
    };
  });
  result.browser = await browser.version();
  result.model_sha256 = createHash('sha256').update(model).digest('hex');
  await writeFile(receiptPath, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
  if (!result.gate_p50_lt_250ms) process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}
