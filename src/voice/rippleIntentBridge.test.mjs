import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RIPPLE_MESSAGE_TYPE,
  createRippleIntentBridge,
  rippleBridgeEnabled,
  toAodlIntent,
} from './rippleIntentBridge.js';

const fired = (label, text = 'have scout research floods') => ({
  label,
  text,
  confidence: 0.97123,
  fired: true,
});

test('ignore and abstained decisions publish nothing', async () => {
  assert.equal(await toAodlIntent(fired('ignore')), null);
  assert.equal(await toAodlIntent({ ...fired('direct'), fired: false }), null);
  assert.equal(await toAodlIntent(null), null);
});

test('each routed label maps to its AODL target kind and relation', async () => {
  const expected = {
    direct: ['tool', 'control'],
    manipulate: ['stateStore', 'data'],
    query: ['tool', 'observation'],
    delegate: ['executor', 'delegation'],
    ask: ['humanGate', 'control'],
  };
  for (const [label, [kind, relation]] of Object.entries(expected)) {
    const doc = await toAodlIntent(fired(label));
    assert.equal(doc.specVersion, '0.2');
    assert.equal(doc.intentGraph.nodes[1].kind, kind, label);
    assert.equal(doc.intentGraph.edges[0].relation, relation, label);
    assert.match(doc.provenance.sourceHash, /^[a-f0-9]{64}$/);
    assert.equal(doc.policies.jev.shadow, true);
    assert.equal(doc.policies.jev.confidence, 0.9712);
    const harness = doc.intentGraph.nodes.filter((n) => 'harness' in n);
    assert.deepEqual(
      harness.map((n) => n.kind),
      kind === 'executor' ? ['executor'] : [],
      'harness only on executors (hotl-0.2 rule)',
    );
  }
});

test('intent documents are deterministic per label and utterance', async () => {
  const a = await toAodlIntent(fired('query', 'how many ships'));
  const b = await toAodlIntent(fired('query', 'how many ships'));
  const c = await toAodlIntent(fired('query', 'how many planes'));
  assert.deepEqual(a, b);
  assert.notEqual(a.graphId, c.graphId);
});

test('bridge posts typed messages on the channel and to an explicit origin only', async () => {
  const channelMsgs = [];
  const targetMsgs = [];
  const bridge = createRippleIntentBridge({
    channel: { postMessage: (m) => channelMsgs.push(m), close() {} },
    target: { postMessage: (m, origin) => targetMsgs.push([m, origin]) },
    targetOrigin: 'https://ripple.test',
  });
  assert.equal(await bridge.publish(fired('ignore')), null);
  const doc = await bridge.publish(fired('delegate'));
  assert.equal(channelMsgs.length, 1);
  assert.deepEqual(channelMsgs[0], { type: RIPPLE_MESSAGE_TYPE, doc });
  assert.equal(targetMsgs[0][1], 'https://ripple.test');
  assert.equal(bridge.published().length, 1);

  const noOrigin = [];
  const quiet = createRippleIntentBridge({
    channel: { postMessage() {} },
    target: { postMessage: (m, o) => noOrigin.push(o) },
  });
  await quiet.publish(fired('direct'));
  assert.deepEqual(
    noOrigin,
    [],
    'never posts to a window without an explicit origin',
  );
});

test('?rippleBridge=1 is the only switch', () => {
  assert.equal(
    rippleBridgeEnabled({ href: 'https://g/?rippleBridge=1' }),
    true,
  );
  assert.equal(
    rippleBridgeEnabled({ href: 'https://g/?rippleBridge=0' }),
    false,
  );
  assert.equal(rippleBridgeEnabled({ href: 'nope' }), false);
});
