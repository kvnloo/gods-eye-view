/**
 * Typed ripple group-flow bridge (`?rippleBridge=1`).
 *
 * Turns one JEV shadow decision into an AODL HOTL 0.2 intent document
 * (kvnloo/aodl schema/hotl-0.2.schema.json) and publishes it to a ripple room
 * over a BroadcastChannel / opener postMessage. The document is an
 * *observation* for the room's humans and agents: nothing executes until a
 * room participant acts on it. `ignore` and abstained decisions publish nothing.
 *
 *   direct     want --control-->     gev (tool)
 *   manipulate want --data-->        ripple-room (stateStore)
 *   query      want --observation--> gev (tool)
 *   delegate   want --delegation-->  agent (executor, harness "ripple")
 *   ask        want --control-->     room (humanGate)
 */

export const RIPPLE_CHANNEL = 'ripple-gev-bridge';
export const RIPPLE_MESSAGE_TYPE = 'gev.aodl.intent';

/**
 * @typedef {'direct'|'manipulate'|'query'|'delegate'|'ask'} RoutedLabel
 * @typedef {{ id: string, kind: string, ports: Array<{id: string, direction: 'in'|'out', schema: string}>,
 *   capabilities: string[], authorityCeiling: string[], lifecycle: 'declared', harness?: string }} AodlNode
 * @typedef {{ specVersion: '0.2', graphId: string, revision: number,
 *   intentGraph: { nodes: AodlNode[], edges: object[] }, policies: object,
 *   constraints: { budgets: object, termination: object }, provenance: { sourceHash: string, source: string } }} AodlIntentDoc
 */

const TARGETS = /** @type {const} */ ({
  direct: { id: 'gev', kind: 'tool', relation: 'control', grant: ['execute'] },
  manipulate: {
    id: 'ripple-room',
    kind: 'stateStore',
    relation: 'data',
    grant: ['store'],
  },
  query: { id: 'gev', kind: 'tool', relation: 'observation', grant: ['read'] },
  delegate: {
    id: 'agent',
    kind: 'executor',
    relation: 'delegation',
    grant: ['execute'],
  },
  ask: {
    id: 'room',
    kind: 'humanGate',
    relation: 'control',
    grant: ['approve'],
  },
});

const node = (id, kind, capabilities, extra = {}) => ({
  id,
  kind,
  ports: [
    { id: 'in', direction: 'in', schema: 'Intent' },
    { id: 'out', direction: 'out', schema: 'Intent' },
  ],
  capabilities,
  authorityCeiling: capabilities,
  lifecycle: 'declared',
  ...extra,
});

/** Lowercase hex sha256 (WebCrypto in browsers, node:crypto's webcrypto in tests). */
export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

/**
 * Build the AODL intent document for one fired decision, or null.
 * @param {{ label: string, confidence: number, fired: boolean, text: string, id?: number }} decision
 * @returns {Promise<AodlIntentDoc | null>}
 */
export async function toAodlIntent(decision) {
  if (!decision?.fired) return null;
  const target = TARGETS[/** @type {RoutedLabel} */ (decision.label)];
  if (!target) return null;
  const sourceHash = await sha256Hex(`jev:${decision.label}:${decision.text}`);
  const graphId = `gev-jev-${sourceHash.slice(0, 12)}`;
  const nodes = [
    node('want', 'task', ['store']),
    node(
      target.id,
      target.kind,
      target.grant,
      target.kind === 'executor' ? { harness: 'ripple' } : {},
    ),
  ];
  const edge = {
    id: `e-want-${target.id}`,
    relation: target.relation,
    from: 'want',
    to: target.id,
    fromPort: 'out',
    toPort: 'in',
    delivery: {
      order: 'ordered',
      idempotent: true,
      timeoutMs: 60000,
      maxRetries: 0,
    },
    authority: {
      grant: target.grant,
      delegationDepth: target.kind === 'executor' ? 1 : 0,
    },
    provenance: { sourceHash },
  };
  return {
    specVersion: '0.2',
    graphId,
    revision: 0,
    intentGraph: { nodes, edges: [edge] },
    policies: {
      kinds: target.kind === 'humanGate' ? ['human_gate'] : ['sequence'],
      protocol: 'gev-jev-shadow',
      jev: {
        label: decision.label,
        confidence: Number(decision.confidence.toFixed(4)),
        shadow: true,
        utterance: decision.text,
      },
    },
    constraints: { budgets: { attention: 1 }, termination: { on: 'room.ack' } },
    provenance: { source: 'gev/src/voice/jevShadowRouter.js', sourceHash },
  };
}

/** `?rippleBridge=1` turns publishing on. */
export const rippleBridgeEnabled = (location = globalThis.location) => {
  try {
    return (
      new URL(String(location?.href ?? '')).searchParams.get('rippleBridge') ===
      '1'
    );
  } catch {
    return false;
  }
};

/**
 * A publisher that posts AODL intents to ripple. Same-origin tabs use
 * BroadcastChannel; an opener/parent ripple window gets postMessage with the
 * explicit `targetOrigin` (never '*').
 * @param {{ channel?: { postMessage(m: unknown): void, close?(): void },
 *   target?: { postMessage(m: unknown, origin: string): void } | null, targetOrigin?: string }} [io]
 */
export function createRippleIntentBridge(io = {}) {
  const channel =
    io.channel ??
    (typeof BroadcastChannel === 'function'
      ? new BroadcastChannel(RIPPLE_CHANNEL)
      : null);
  const target = io.target ?? null;
  const published = [];
  return {
    published: () => published.slice(),
    async publish(decision) {
      const doc = await toAodlIntent(decision);
      if (!doc) return null;
      const message = { type: RIPPLE_MESSAGE_TYPE, doc };
      channel?.postMessage(message);
      if (target && io.targetOrigin)
        target.postMessage(message, io.targetOrigin);
      published.push(doc);
      return doc;
    },
    close() {
      channel?.close?.();
    },
  };
}
