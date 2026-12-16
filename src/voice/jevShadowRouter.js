/**
 * JEV shadow intent router (UX-08/25).
 *
 * Classifies every final user transcript into one of six routing intents —
 * direct | manipulate | query | delegate | ask | ignore — with a <150M INT8
 * ONNX model running in a module WebWorker. Shadow mode only: decisions are
 * recorded and published to observers (and, with `?rippleBridge=1`, to the
 * ripple room as AODL intents); they never call a tool or change the scene.
 *
 * Opt-in: `?jevShadow=1` plus a model base URL from `?jevModel=` or
 * localStorage `gev.jevShadow.modelUrl`. The base URL must serve
 * `jev_router.int8.onnx`, `vocab.txt` and `calibration.json`. Weights are
 * never committed; they live in a private Hugging Face repository.
 * Set `?jevRevision=` to the certified revision to verify a mirror's files.
 */

import { createRippleIntentBridge } from './rippleIntentBridge.js';

export const JEV_LABELS = Object.freeze([
  'direct',
  'manipulate',
  'query',
  'delegate',
  'ask',
  'ignore',
]);
export const JEV_MAX_LEN = 32;
export const JEV_MODEL_MANIFEST = Object.freeze({
  repo: 'kvnloo/gev-models',
  revision: '69e18572cc5589b8b60a383669c40f0b864a4f80',
  directory: 'jev-router/v2-4cdb6b',
  manifestSha256:
    '6e0b63425abf8acaca16a76383a1eb5125094f50abc008d1185be8d87f585d87',
  files: Object.freeze({
    'jev_router.int8.onnx':
      '1e19520895b854ad116da11ca35253360817ede677bfdb193a6a88bc5c04984f',
    'vocab.txt':
      '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3',
    'calibration.json':
      'e2529dc15d5798dde18a6daa710b3a33ec5fdddc0f813fd650e63907e2c33fa5',
  }),
});
const MODEL_URL_KEY = 'gev.jevShadow.modelUrl';
const HISTORY = 50;

/**
 * @typedef {{ temperature: number, tau_direct: number, tau_any: number }} JevCalibration
 * @typedef {{ label: string, confidence: number, fired: boolean,
 *   probs: Record<string, number> }} JevDecision
 */

/** Opt-in config from the page URL and storage, or null when off. */
export function jevShadowConfig(
  location = globalThis.location,
  storage = globalThis.localStorage,
) {
  let params;
  try {
    params = new URL(String(location?.href ?? '')).searchParams;
  } catch {
    return null;
  }
  if (params.get('jevShadow') !== '1') return null;
  let modelUrl = params.get('jevModel');
  try {
    modelUrl ||= storage?.getItem?.(MODEL_URL_KEY) || null;
  } catch {
    // Storage can throw in sandboxed frames; the URL parameter still works.
  }
  if (!modelUrl) return null;
  const revision = params.get('jevRevision');
  if (revision !== null && revision !== JEV_MODEL_MANIFEST.revision)
    return null;
  return {
    modelUrl: modelUrl.replace(/\/+$/, ''),
    rippleBridge: params.get('rippleBridge') === '1',
    ...(revision ? { revision } : {}),
  };
}

/**
 * Verify a model asset against the SHA-256 pinned by the certified revision.
 * @param {ArrayBuffer} bytes
 * @param {string} expectedSha256
 * @param {string} name
 */
export async function verifyJevAsset(bytes, expectedSha256, name) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const actual = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  if (actual !== expectedSha256)
    throw new Error(`JEV asset digest mismatch: ${name}`);
}

/**
 * Temperature-scaled decision with safe abstention: a class fires only at
 * calibrated confidence >= tau, and `direct` needs the stricter tau_direct.
 * @param {ArrayLike<number>} logits
 * @param {JevCalibration} calibration
 * @returns {JevDecision}
 */
export function decideJev(
  logits,
  { temperature = 1, tau_direct = 0.9, tau_any = 0.5 } = {},
) {
  const z = Array.from(logits, (x) => x / temperature);
  const max = Math.max(...z);
  const e = z.map((x) => Math.exp(x - max));
  const sum = e.reduce((a, b) => a + b, 0);
  const p = e.map((x) => x / sum);
  let best = 0;
  for (let i = 1; i < p.length; i++) if (p[i] > p[best]) best = i;
  const label = JEV_LABELS[best];
  const confidence = p[best];
  const fired = confidence >= (label === 'direct' ? tau_direct : tau_any);
  return {
    label,
    confidence,
    fired,
    probs: Object.fromEntries(JEV_LABELS.map((l, i) => [l, p[i]])),
  };
}

/** The exact string the model was trained on: `<kind> <name>: <text>`. */
export const jevInput = (text, speaker = 'human user') =>
  `${speaker}: ${String(text ?? '').trim()}`;

// ---------------------------------------------------------------- WordPiece
const isPunct = (ch) => {
  const c = ch.codePointAt(0);
  return (
    (c >= 33 && c <= 47) ||
    (c >= 58 && c <= 64) ||
    (c >= 91 && c <= 96) ||
    (c >= 123 && c <= 126) ||
    /\p{P}/u.test(ch)
  );
};

/**
 * BERT uncased WordPiece tokenizer (lowercase, strip accents, split on
 * whitespace and punctuation, greedy longest-match subwords).
 * @param {string} vocabText one token per line (the pinned base vocab.txt)
 */
export function createWordPiece(vocabText) {
  const vocab = new Map();
  vocabText.split('\n').forEach((t, i) => {
    const tok = t.replace(/\r$/, '');
    if (tok && !vocab.has(tok)) vocab.set(tok, i);
  });
  const id = (t) => vocab.get(t);
  const CLS = id('[CLS]');
  const SEP = id('[SEP]');
  const UNK = id('[UNK]');
  const PAD = id('[PAD]') ?? 0;

  function basic(text) {
    const clean = text
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{Mn}/gu, '')
      .replace(/[\u0000\ufffd\p{Cc}]/gu, ' ');
    const out = [];
    for (const word of clean.split(/\s+/)) {
      let cur = '';
      for (const ch of word) {
        if (isPunct(ch)) {
          if (cur) out.push(cur);
          out.push(ch);
          cur = '';
        } else cur += ch;
      }
      if (cur) out.push(cur);
    }
    return out;
  }

  function wordpiece(word) {
    if (word.length > 100) return [UNK];
    const pieces = [];
    let start = 0;
    while (start < word.length) {
      let end = word.length;
      let found;
      while (start < end) {
        const sub = (start > 0 ? '##' : '') + word.slice(start, end);
        if (vocab.has(sub)) {
          found = vocab.get(sub);
          break;
        }
        end--;
      }
      if (found === undefined) return [UNK];
      pieces.push(found);
      start = end;
    }
    return pieces;
  }

  /** @returns {{ ids: number[], mask: number[] }} padded to maxLen */
  function encode(text, maxLen = JEV_MAX_LEN) {
    const body = basic(text)
      .flatMap(wordpiece)
      .slice(0, maxLen - 2);
    const ids = [CLS, ...body, SEP];
    const mask = ids.map(() => 1);
    while (ids.length < maxLen) {
      ids.push(PAD);
      mask.push(0);
    }
    return { ids, mask };
  }
  return { encode, size: vocab.size };
}

// ---------------------------------------------------------------- controller
const defaultWorker = () =>
  new Worker(new URL('./jevShadowRouter.worker.js', import.meta.url), {
    type: 'module',
  });

/**
 * Subscribe a shadow router to a voice session. Returns null when disabled.
 * @param {{ subscribe(fn: (event: any) => void): () => void }} session
 * @param {{ config?: ReturnType<typeof jevShadowConfig>, createWorker?: () => Worker,
 *   onDecision?: (record: object) => void, now?: () => number }} [options]
 */
export function createJevShadowRouter(session, options = {}) {
  const config =
    options.config === undefined ? jevShadowConfig() : options.config;
  if (!config || !session?.subscribe) return null;
  const now =
    options.now ?? (() => globalThis.performance?.now?.() ?? Date.now());
  const worker = (options.createWorker ?? defaultWorker)();
  const pending = new Map();
  const history = [];
  let calibration = null;
  let seq = 0;
  let ready = false;
  const queue = [];

  const send = (msg) => (ready ? worker.postMessage(msg) : queue.push(msg));
  worker.onmessage = ({ data }) => {
    if (data?.type === 'ready') {
      calibration = data.calibration;
      ready = true;
      queue.splice(0).forEach((m) => worker.postMessage(m));
      return;
    }
    if (data?.type === 'error') {
      if (data.id !== undefined) pending.delete(data.id);
      else {
        pending.clear();
        queue.length = 0;
        unsubscribe?.();
      }
      options.onError?.(new Error(data.message));
      return;
    }
    if (data?.type !== 'result') return;
    const job = pending.get(data.id);
    if (!job) return;
    pending.delete(data.id);
    const record = {
      id: data.id,
      itemId: job.itemId,
      text: job.text,
      shadow: true,
      ...decideJev(data.logits, calibration ?? undefined),
      modelMs: data.ms,
      totalMs: now() - job.t0,
    };
    history.push(record);
    if (history.length > HISTORY) history.shift();
    options.onDecision?.(record);
  };
  worker.onerror = (e) => {
    options.onError?.(e);
  };
  const unsubscribe = session.subscribe((event) => {
    if (event?.type !== 'transcript' || event.role !== 'user' || !event.final)
      return;
    const text = String(event.text ?? '').trim();
    if (!text) return;
    const id = ++seq;
    pending.set(id, { text, itemId: event.itemId ?? null, t0: now() });
    send({ type: 'classify', id, input: jevInput(text) });
  });

  worker.postMessage({
    type: 'init',
    modelUrl: config.modelUrl,
    ...(config.revision ? { revision: config.revision } : {}),
  });
  return {
    config,
    decisions: () => history.slice(),
    dispose() {
      unsubscribe?.();
      worker.terminate();
      pending.clear();
    },
  };
}

/**
 * App entry: shadow router plus, with `?rippleBridge=1`, the ripple AODL
 * bridge. Null (and zero cost) unless `?jevShadow=1` and a model URL are set.
 */
export function startJevShadow(session, options = {}) {
  const config =
    options.config === undefined ? jevShadowConfig() : options.config;
  if (!config) return null;
  const bridge = config.rippleBridge
    ? (options.createBridge ?? createRippleIntentBridge)()
    : null;
  const router = createJevShadowRouter(session, {
    ...options,
    config,
    onDecision(record) {
      options.onDecision?.(record);
      globalThis.dispatchEvent?.(
        new CustomEvent('gev:jev-shadow', { detail: record }),
      );
      bridge?.publish(record);
    },
  });
  if (!router) {
    bridge?.close();
    return null;
  }
  return {
    ...router,
    bridge,
    dispose() {
      router.dispose();
      bridge?.close();
    },
  };
}
