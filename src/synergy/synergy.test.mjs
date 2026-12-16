import '../testSupport/registerDom.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createApp, nextTick } from 'vue';
import SynergyView from '../ui/views/SynergyView.vue';
import { evaluateIndependence, loadDeck, revision } from './synergyDeck.js';
import { createRoom, connectRoom } from './rippleGroupFlow.js';
import { claimLease, taskBundle, glassPane } from './taskDispatch.js';
import { wantsSynergy } from '../../server/standalone/synergy.js';

const read = (name) => readFile('public/synergy/' + name);
const deck = await loadDeck(read);
test('exact opt-in only, no layer token or default markup change', async () => {
  for (const off of [
    '/',
    '/?synergy=0',
    '/?synergy=true',
    '/assets/foo?synergy=1',
    '/?x=synergy=1',
  ])
    assert.equal(wantsSynergy(off), false);
  assert.ok(wantsSynergy('/?other=1&synergy=1'));
  assert.ok(
    wantsSynergy(new URL('https://example.org/index.html?%73ynergy=1')),
  );
  assert.equal(wantsSynergy(new URL('https://example.org/?seed=123')), false);
  const html = await readFile('index.html', 'utf8');
  assert.doesNotMatch(html, /synergy/i);
  assert.equal(html.match(/data-gev-view=/g).length, 10);
});
test(
  'built default HTML and JS are byte-identical to pinned build',
  { skip: !process.env.GEV_BASE_DIST },
  async () => {
    const baseline = process.env.GEV_BASE_DIST;
    for (const path of [
      'index.html',
      ...(await readdir(baseline + '/assets'))
        .filter((p) => p.endsWith('.js'))
        .map((p) => 'assets/' + p),
    ]) {
      assert.ok(
        (await readFile('dist/' + path)).equals(
          await readFile(baseline + '/' + path),
        ),
        path,
      );
    }
    assert.match(
      await readFile('dist/synergy.html', 'utf8'),
      /synergy\/mount-/,
    );
  },
);
test('only distinct macro and field perspectives triangulate', () => {
  assert.equal(
    evaluateIndependence(['AI', 'feed', 'feed']).independentRoots,
    1,
  );
  assert.equal(
    evaluateIndependence(['resident', 'local']).canTriangulate,
    false,
  );
  assert.equal(
    evaluateIndependence(['agency', 'L0/synthetic']).canTriangulate,
    false,
  );
  assert.equal(
    evaluateIndependence(['agency', 'local', 'local']).canTriangulate,
    true,
  );
  assert.equal(
    evaluateIndependence(['agency', 'resident']).independentRoots,
    2,
  );
  assert.equal(evaluateIndependence().independentRoots, 0);
});
test('pinned HUM-15 theater scores reproduce the public receipt', () => {
  assert.equal(deck.dossiers.length, 3);
  for (const d of deck.dossiers) {
    const { verdict, ...reported } =
      deck.bundle.independence.per_theater[d.id].independence;
    const { verdict: label, ...score } = d.score;
    assert.deepEqual(score, reported);
    assert.ok(d.path.length > 1 && Math.abs(d.path[0][0] - d.start.lon) < 0.1);
  }
});
for (const file of ['claim_bundle.v1.json', 'relief_policy_v1.json'])
  test('reject tampered ' + file, async () => {
    await assert.rejects(
      loadDeck((name) => (name === file ? Buffer.from('{}') : read(name))),
      /Invalid HUM-15/,
    );
  });
test('concurrent room changes converge independently with no echo or stale replay', () => {
  const wire = [],
    a = {},
    b = {};
  const make = (actor, state) =>
    createRoom(
      actor,
      (msg) => wire.push(msg),
      (k, v) => (state[k] = v),
    );
  const left = make('a', a),
    right = make('b', b);
  left.publish('focus', 'darfur');
  right.publish('focus', 'rasuwa');
  left.publish('pin/darfur', true);
  right.publish('layers', ['sites']);
  left.publish('viewport', { x: 1, y: -2, zoom: 3000 });
  for (const update of wire.slice().reverse()) {
    left.receive(update);
    right.receive(update);
  }
  assert.deepEqual(a, b);
  assert.equal(a.focus, 'rasuwa');
  assert.equal(wire.length, 5);
  left.receive({ type: 'gev.join.v1', actor: 'c' });
  assert.equal(wire.length, 9);
});
test('reject malformed frames and keep presence ephemeral', () => {
  const wire = [],
    seen = [];
  const room = createRoom(
    'a',
    (v) => wire.push(v),
    (k, v) => seen.push(v),
  );
  for (const [key, value] of [
    ['viewport', { x: 200, y: 0, zoom: 10 }],
    ['layers', ['arbitrary']],
    ['focus', 'unlisted'],
    ['presence', { peerId: 'b' }],
    ['__proto__', true],
  ])
    room.publish(key, value);
  assert.equal(wire.length, 0);
  room.publish('presence', {
    peerId: 'a',
    kind: 'agent',
    name: 'R',
    cursor: { x: 0.1, y: 0.3 },
    selection: [],
    headsDown: false,
    color: '#eee',
  });
  room.receive({ type: 'gev.join.v1', actor: 'b' });
  assert.equal(wire.length, 1);
  assert.equal(seen.length, 1);
});
test('six JEV labels, no transcript in AODL, no tool execution or abstentions', async () => {
  const sent = [],
    received = [];
  const publisher = createRoom(
    'a',
    (m) => sent.push(m),
    () => {},
  );
  const receiver = createRoom(
    'b',
    () => assert.fail(),
    (k, v) => received.push(v.label),
  );
  const labels = ['direct', 'manipulate', 'query', 'delegate', 'ask'];
  for (const label of [...labels, 'ignore', 'invalid'])
    await publisher.decision({
      label,
      fired: true,
      text: 'private',
      confidence: 0.9,
    });
  await publisher.decision({ label: 'direct', fired: false, confidence: 0.55 });
  for (const message of sent) {
    assert.equal(message.doc.specVersion, '0.2');
    receiver.receive(message);
  }
  assert.deepEqual(received, labels);
  assert.doesNotMatch(JSON.stringify(sent), /private/);
});
test('offline loopback applies one update', () => {
  let count = 0;
  const room = connectRoom(
    'local',
    () => count++,
    () => {},
    'local',
  );
  room.publish('pin/harvey', true);
  room.close();
  assert.equal(count, 1);
});
test('claims have a bounded lease and a task base, receipt cannot invent a verified head', () => {
  const claim = claimLease(21, 'user', revision, new Date('2026-12-16T00:00Z'));
  assert.equal(claim.expires_at, '2026-12-19T00:00:00.000Z');
  for (const h of [0, 169])
    assert.throws(() => claimLease(21, 'user', revision, new Date(), h));
  assert.throws(() => claimLease(21, 'user', 'main'));
  const task = taskBundle(deck.dossiers[0], deck.bundle, claim);
  assert.equal(task.receipt.head_revision, null);
  assert.equal(task.brief.location.lat, 30.05);
  assert.equal(task['claim_bundle.v1.json'].selection.field_observation, false);
  assert.equal(task.brief.source_revision, revision);
});
test('Civ pane keeps unknown values distinct and gate short', () => {
  const pane = glassPane({ ...deck.dossiers[1], p95: null });
  assert.equal(pane.schema, 'civ.glass-pane.v0');
  assert.equal(pane.metric.value, '?');
  assert.equal(pane.context.evidence, 'unverified');
  assert.ok(pane.context.gate.length <= 42);
});
test('mounted deck presents all tiers, switches theater and exports a Civ event', async () => {
  const root = document.createElement('div');
  const app = createApp(SynergyView, { deck });
  app.mount(root);
  try {
    assert.equal(root.querySelectorAll('.tier').length, 5);
    assert.match(root.textContent, /no field observations/i);
    root.querySelectorAll('nav button')[1].click();
    await nextTick();
    assert.match(root.textContent, /Chilime/);
    let event;
    window.addEventListener('civ:glass-pane', (e) => (event = e.detail), {
      once: true,
    });
    Array.from(root.querySelectorAll('button'))
      .find((el) => el.textContent.includes('Civ'))
      .click();
    assert.equal(event.context.id, 'rasuwa');
  } finally {
    app.unmount();
  }
});

test('two BroadcastChannel participants share pins, layers and normalized cursors', async (t) => {
  const { BroadcastChannel } = await import('node:worker_threads');
  const original = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = BroadcastChannel;
  const rows = [];
  const { promise, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(
    () => reject(new Error('room delivery timed out')),
    3000,
  );
  const a = connectRoom(
    'tabs',
    () => {},
    () => {},
    'alpha',
  );
  const b = connectRoom(
    'tabs',
    (key, v) => {
      rows.push([key, v]);
      if (key === 'presence') resolve();
    },
    () => {},
    'beta',
  );
  t.after(() => {
    clearTimeout(timer);
    a.close();
    b.close();
    globalThis.BroadcastChannel = original;
  });
  a.publish('pin/harvey', true);
  a.publish('layers', ['sites']);
  a.publish('presence', {
    peerId: 'alpha',
    kind: 'human',
    name: 'Test',
    color: '#eee',
    selection: ['harvey'],
    headsDown: false,
    cursor: { x: 0.3, y: 0.8 },
  });
  await promise;
  assert.deepEqual(rows.slice(0, 2), [
    ['pin/harvey', true],
    ['layers', ['sites']],
  ]);
  assert.deepEqual(rows[2][1].cursor, { x: 0.3, y: 0.8 });
});
test('same-origin relay joins on open, ignores invalid frames and disconnects', (t) => {
  const Original = globalThis.WebSocket;
  let socket;
  const sent = [],
    updates = [];
  globalThis.WebSocket = class {
    constructor(url) {
      socket = this;
      this.url = url;
      this.readyState = 1;
    }
    send(data) {
      sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  };
  t.after(() => {
    globalThis.WebSocket = Original;
  });
  const room = connectRoom(
    'relay',
    (k, v) => updates.push([k, v]),
    () => {},
    'beta',
  );
  assert.equal(socket.url.href, 'ws://localhost/synergy/room');
  socket.onopen();
  assert.equal(sent[0].type, 'gev.join.v1');
  socket.onmessage({ data: '{' });
  socket.onmessage({
    data: JSON.stringify({
      type: 'gev.room.v1',
      key: 'focus',
      actor: 'a',
      clock: 4,
      value: 'darfur',
    }),
  });
  assert.deepEqual(updates, [['focus', 'darfur']]);
  room.close();
  assert.equal(socket.readyState, 3);
});
