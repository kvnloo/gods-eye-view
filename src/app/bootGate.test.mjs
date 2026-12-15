import test from 'node:test';
import assert from 'node:assert/strict';
import {
  holdBootGate,
  isBootGateOpen,
  releaseBootGate,
  whenBootGateOpen,
} from './bootGate.js';

test.afterEach(() => releaseBootGate());

test('the gate is open until held, so direct callers never wait', async () => {
  assert.equal(isBootGateOpen(), true);
  await whenBootGateOpen();
});

test('a held gate wakes every waiter once, and release is idempotent', async () => {
  holdBootGate();
  assert.equal(isBootGateOpen(), false);
  const order = [];
  const a = whenBootGateOpen().then(() => order.push('a'));
  const b = whenBootGateOpen().then(() => order.push('b'));
  await Promise.resolve();
  assert.deepEqual(order, []);
  releaseBootGate();
  releaseBootGate();
  await Promise.all([a, b]);
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(isBootGateOpen(), true);
});
