import test from 'node:test';
import assert from 'node:assert/strict';
import {
  JEV_LABELS,
  JEV_MODEL_MANIFEST,
  createJevShadowRouter,
  createWordPiece,
  decideJev,
  jevInput,
  jevShadowConfig,
  startJevShadow,
  verifyJevAsset,
} from './jevShadowRouter.js';

const loc = (q) => ({ href: `https://gev.test/${q}` });
const store = (v) => ({ getItem: () => v });

test('shadow router is off unless ?jevShadow=1 and a model URL are both present', () => {
  assert.equal(jevShadowConfig(loc(''), store('https://m')), null);
  assert.equal(jevShadowConfig(loc('?jevShadow=1'), store(null)), null);
  assert.deepEqual(
    jevShadowConfig(loc('?jevShadow=1&jevModel=https://m/x/'), store(null)),
    {
      modelUrl: 'https://m/x',
      rippleBridge: false,
    },
  );
  assert.deepEqual(
    jevShadowConfig(loc('?jevShadow=1&rippleBridge=1'), store('https://s')),
    {
      modelUrl: 'https://s',
      rippleBridge: true,
    },
  );
  const throwing = {
    getItem: () => {
      throw new Error('denied');
    },
  };
  assert.equal(jevShadowConfig(loc('?jevShadow=1'), throwing), null);
});

test('certified revision is forwarded and rejects unexpected asset bytes', async () => {
  const { revision, manifestSha256, files } = JEV_MODEL_MANIFEST;
  assert.match(revision, /^[0-9a-f]{40}$/);
  for (const sha of [manifestSha256, ...Object.values(files)]) {
    assert.match(sha, /^[0-9a-f]{64}$/);
  }
  const url = '?jevShadow=1&jevModel=https://m';
  assert.equal(jevShadowConfig(loc(`${url}&jevRevision=unknown`)), null);
  const config = jevShadowConfig(loc(`${url}&jevRevision=${revision}`));
  const worker = fakeWorker();
  const session = fakeSession();
  const errors = [];
  const router = createJevShadowRouter(session, {
    config,
    createWorker: () => worker,
    onError: (error) => errors.push(error.message),
  });
  assert.deepEqual(worker.sent, [
    { type: 'init', modelUrl: 'https://m', revision },
  ]);
  const bytes = new TextEncoder().encode('abc').buffer;
  await verifyJevAsset(
    bytes,
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'fixture.txt',
  );
  await assert.rejects(
    verifyJevAsset(bytes, JEV_MODEL_MANIFEST.files['vocab.txt'], 'vocab.txt'),
    /JEV asset digest mismatch: vocab.txt/,
  );
  worker.reply({
    type: 'error',
    message: 'JEV asset digest mismatch: vocab.txt',
  });
  assert.equal(session.size(), 0);
  assert.deepEqual(errors, ['JEV asset digest mismatch: vocab.txt']);
  router.dispose();
});

test('decideJev applies temperature and abstains on low-confidence direct', () => {
  const cal = { temperature: 2, tau_direct: 0.95, tau_any: 0.5 };
  const confidentDirect = decideJev([12, 0, 0, 0, 0, 0], cal);
  assert.equal(confidentDirect.label, 'direct');
  assert.equal(confidentDirect.fired, true);
  const shakyDirect = decideJev([3, 1, 0, 0, 0, 0], cal);
  assert.equal(shakyDirect.label, 'direct');
  assert.equal(
    shakyDirect.fired,
    false,
    'a direct below tau_direct must not fire',
  );
  const query = decideJev([0, 0, 4, 0, 0, 0], cal); // p≈0.60 at T=2
  assert.equal(query.label, 'query');
  assert.equal(query.fired, true, 'non-direct classes use the looser tau_any');
  const sum = Object.values(query.probs).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.deepEqual(Object.keys(query.probs), [...JEV_LABELS]);
});

test('jevInput matches the training format', () => {
  assert.equal(jevInput('  fly to Tokyo '), 'human user: fly to Tokyo');
});

test('WordPiece lowercases, strips accents, splits punctuation and subwords', () => {
  const vocab = [
    '[PAD]',
    '[UNK]',
    '[CLS]',
    '[SEP]',
    'human',
    'user',
    ':',
    'fly',
    'to',
    'sao',
    'paulo',
    'zoom',
    '##ing',
    '!',
    'gev',
    ',',
  ].join('\n');
  const wp = createWordPiece(vocab);
  const { ids, mask } = wp.encode(
    'Human user: GEV, fly to São Paulo zooming!',
    16,
  );
  assert.deepEqual(
    ids.slice(0, 14),
    [2, 4, 5, 6, 14, 15, 7, 8, 9, 10, 11, 12, 13, 3],
  );
  assert.deepEqual(ids.slice(14), [0, 0]);
  assert.deepEqual(mask, [...Array(14).fill(1), 0, 0]);
  assert.equal(wp.encode('qqq', 4).ids[1], 1, 'unknown words become [UNK]');
  assert.equal(
    wp.encode('fly '.repeat(40), 8).ids.length,
    8,
    'truncates to maxLen',
  );
});

function fakeSession() {
  const subs = new Set();
  return {
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    emit: (e) => subs.forEach((fn) => fn(e)),
    size: () => subs.size,
  };
}

function fakeWorker() {
  const w = {
    sent: [],
    terminated: false,
    postMessage(m) {
      w.sent.push(m);
    },
    terminate() {
      w.terminated = true;
    },
    reply(data) {
      w.onmessage({ data });
    },
  };
  return w;
}

test('router classifies only final user transcripts, queues until ready, never acts', () => {
  const session = fakeSession();
  const worker = fakeWorker();
  const decisions = [];
  let t = 0;
  const router = createJevShadowRouter(session, {
    config: { modelUrl: 'https://m', rippleBridge: false },
    createWorker: () => worker,
    onDecision: (d) => decisions.push(d),
    now: () => (t += 5),
  });
  assert.deepEqual(worker.sent, [{ type: 'init', modelUrl: 'https://m' }]);
  session.emit({
    type: 'transcript',
    role: 'assistant',
    text: 'hi',
    final: true,
  });
  session.emit({
    type: 'transcript',
    role: 'user',
    text: 'fly to',
    final: false,
  });
  session.emit({ type: 'transcript', role: 'user', text: '   ', final: true });
  session.emit({
    type: 'transcript',
    role: 'user',
    text: 'fly to tokyo',
    final: true,
    itemId: 'it1',
  });
  assert.equal(
    worker.sent.length,
    1,
    'classify waits for the worker to be ready',
  );
  worker.reply({
    type: 'ready',
    calibration: { temperature: 1, tau_direct: 0.9, tau_any: 0.5 },
  });
  assert.deepEqual(worker.sent[1], {
    type: 'classify',
    id: 1,
    input: 'human user: fly to tokyo',
  });
  worker.reply({ type: 'result', id: 1, logits: [9, 0, 0, 0, 0, 0], ms: 3.5 });
  worker.reply({ type: 'result', id: 99, logits: [0, 0, 0, 0, 0, 9], ms: 1 });
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].label, 'direct');
  assert.equal(decisions[0].shadow, true);
  assert.equal(decisions[0].itemId, 'it1');
  assert.equal(decisions[0].modelMs, 3.5);
  assert.deepEqual(
    router.decisions().map((d) => d.text),
    ['fly to tokyo'],
  );
  router.dispose();
  assert.equal(worker.terminated, true);
  assert.equal(session.size(), 0);
});

test('router and bridge are not created when disabled', () => {
  const session = fakeSession();
  assert.equal(createJevShadowRouter(session, { config: null }), null);
  assert.equal(startJevShadow(session, { config: null }), null);
  assert.equal(session.size(), 0);
});

test('startJevShadow publishes fired decisions to the ripple bridge only when enabled', async () => {
  const session = fakeSession();
  const worker = fakeWorker();
  const published = [];
  const bridge = { publish: (d) => published.push(d), close() {} };
  const shadow = startJevShadow(session, {
    config: { modelUrl: 'https://m', rippleBridge: true },
    createWorker: () => worker,
    createBridge: () => bridge,
  });
  worker.reply({
    type: 'ready',
    calibration: { temperature: 1, tau_direct: 0.9, tau_any: 0.5 },
  });
  session.emit({
    type: 'transcript',
    role: 'user',
    text: 'have scout research floods',
    final: true,
  });
  worker.reply({ type: 'result', id: 1, logits: [0, 0, 0, 8, 0, 0], ms: 2 });
  assert.equal(published.length, 1);
  assert.equal(published[0].label, 'delegate');
  shadow.dispose();
});
