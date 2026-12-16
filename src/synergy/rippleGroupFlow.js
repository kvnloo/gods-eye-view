import { digest, theaters } from './synergyDeck.js';

// JSON projection for a Ripple host. The host owns Loro doc writes, identity
// and authorization. Presence is ephemeral and never part of a snapshot.
/** @typedef {{x:number,y:number,zoom:number}} Viewport */
/** @typedef {{peerId:string, kind:'agent'|'human', name:string, cursor:{x:number,y:number}, viewport:Viewport, selection:string[], headsDown:boolean, color:string}} Presence */
/** @typedef {{type:'gev.room.v1',actor:string,clock:number,key:string,value:Viewport|Presence|string|string[]|boolean}} Update */
const routes = ['direct', 'manipulate', 'query', 'delegate', 'ask'];
const inRange = (x, min, max) => Number.isFinite(x) && x >= min && x <= max;
const idOk = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(x);
const viewOk = (v) =>
  inRange(v?.x, -180, 180) &&
  inRange(v.y, -90, 90) &&
  inRange(v.zoom, 1, 100000000);
function valid({ key, value: v, actor }) {
  switch (key) {
    case 'viewport':
      return viewOk(v);
    case 'focus':
      return theaters.includes(v);
    case 'layers':
      return (
        Array.isArray(v) &&
        v.length <= 2 &&
        v.every((l) => ['corridors', 'sites'].includes(l))
      );
    case 'presence':
      return (
        v?.peerId === actor &&
        ['agent', 'human'].includes(v.kind) &&
        typeof v.name === 'string' &&
        v.name.length <= 48 &&
        inRange(v.cursor?.x, 0, 1) &&
        inRange(v.cursor?.y, 0, 1)
      );
    case 'intent':
      return (
        routes.includes(v?.label) &&
        inRange(v.confidence, 0, 1) &&
        v.shadow === true
      );
    default:
      return (
        theaters.some((id) => key === 'pin/' + id) && typeof v === 'boolean'
      );
  }
}

// One last-writer register per shared setting. Lamport ties use a stable
// peer ID order. Joining peers recover individual settings without replaying voice.
export function createRoom(actor, send, onChange) {
  if (!idOk(actor)) throw new Error('Invalid actor');
  const latest = new Map();
  let clock = 0;
  function receive(update) {
    if (update?.type === 'gev.join.v1') {
      if (idOk(update.actor) && update.actor !== actor)
        for (const item of latest.values())
          if (!['presence', 'intent'].includes(item.key)) send(item);
      return;
    }
    if (update?.type === 'gev.aodl.intent') {
      const doc = update.doc;
      if (
        doc?.specVersion === '0.2' &&
        doc.policies?.protocol === 'gev-jev-shadow'
      ) {
        const jev = doc.policies.jev;
        if (valid({ key: 'intent', value: jev }))
          onChange('intent', {
            label: jev.label,
            confidence: jev.confidence,
            shadow: true,
          });
      }
      return;
    }
    if (
      update?.type !== 'gev.room.v1' ||
      !idOk(update.actor) ||
      !Number.isSafeInteger(update.clock) ||
      update.clock < 1 ||
      update.clock > Number.MAX_SAFE_INTEGER - 1000000 ||
      !valid(update)
    )
      return false;
    const { key, value } = update;
    const slot = key === 'presence' ? 'presence/' + update.actor : key;
    const prev = latest.get(slot);
    if (
      prev &&
      (prev.clock > update.clock ||
        (prev.clock === update.clock && prev.actor >= update.actor))
    )
      return false;
    if (!prev && key === 'presence' && latest.size >= 64) return false;
    clock = Math.max(clock, update.clock);
    latest.set(slot, update);
    onChange(key, value, update.actor);
    return true;
  }
  function publish(key, value) {
    const message = { type: 'gev.room.v1', actor, clock: ++clock, key, value };
    if (receive(message)) send(message);
  }
  return {
    receive,
    publish,
    join: () => send({ type: 'gev.join.v1', actor }),
    async decision(d) {
      if (
        d?.fired !== true ||
        !routes.includes(d.label) ||
        !inRange(d.confidence, 0, 1)
      )
        return;
      const value = { label: d.label, confidence: d.confidence, shadow: true };
      onChange('intent', value);
      send(await shadowIntent(value));
    },
  };
}

// Live transport is explicitly selected by the participant. A relay forwards
// JSON frames, never raw Loro data, private transcripts or executable tools.
export function connectRoom(
  mode,
  onChange,
  status,
  actor = crypto.randomUUID(),
) {
  let transport;
  let closed = false;
  const room = createRoom(
    actor,
    (message) => {
      if (closed) return;
      if (mode === 'tabs') transport.postMessage(message);
      else if (mode === 'relay' && transport.readyState === 1)
        transport.send(JSON.stringify(message));
      else if (mode === 'local') room.receive(structuredClone(message));
    },
    onChange,
  );
  if (mode === 'tabs') {
    transport = new BroadcastChannel('ripple-gev-bridge');
    transport.onmessage = (e) => room.receive(e.data);
    room.join();
  } else if (mode === 'relay') {
    const url = new URL('/synergy/room', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    transport = new WebSocket(url);
    transport.onopen = () => {
      status('connected');
      room.join();
    };
    transport.onmessage = (e) => {
      if (typeof e.data !== 'string' || e.data.length > 16384) return;
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      room.receive(msg);
    };
    transport.onclose = () => status('disconnected');
  }
  return {
    ...room,
    actor,
    close() {
      closed = true;
      if (transport) {
        transport.onmessage = transport.onopen = transport.onclose = null;
        transport.close();
      }
    },
  };
}

// Project only the routing decision into AODL HOTL 0.2. Even the hash
// covers the public classification, never the user's original utterance.
async function shadowIntent(value) {
  const [target, kind, relation, capability] = {
    direct: ['gev', 'tool', 'control', 'execute'],
    manipulate: ['ripple-room', 'stateStore', 'data', 'store'],
    query: ['gev', 'tool', 'observation', 'read'],
    delegate: ['agent', 'executor', 'delegation', 'execute'],
    ask: ['room', 'humanGate', 'control', 'approve'],
  }[value.label];
  const sourceHash = await digest(
    new TextEncoder().encode(JSON.stringify(value)),
  );
  const node = (id, kind, grant) => ({
    id,
    kind,
    lifecycle: 'declared',
    capabilities: [grant],
    authorityCeiling: [grant],
    ...(kind === 'executor' ? { harness: 'ripple' } : {}),
    ports: ['in', 'out'].map((direction) => ({
      id: direction,
      direction,
      schema: 'Intent',
    })),
  });
  return {
    type: 'gev.aodl.intent',
    doc: {
      specVersion: '0.2',
      graphId: 'gev-synergy-' + sourceHash.slice(0, 12),
      revision: 0,
      policies: {
        protocol: 'gev-jev-shadow',
        jev: { ...value, utterance: '' },
        kinds: [kind === 'humanGate' ? 'human_gate' : 'sequence'],
      },
      intentGraph: {
        nodes: [node('want', 'task', 'store'), node(target, kind, capability)],
        edges: [
          {
            id: 'review-' + target,
            from: 'want',
            fromPort: 'out',
            to: target,
            toPort: 'in',
            relation,
            authority: {
              grant: [capability],
              delegationDepth: kind === 'executor' ? 1 : 0,
            },
            provenance: { sourceHash },
            delivery: {
              order: 'ordered',
              idempotent: true,
              timeoutMs: 60000,
              maxRetries: 0,
            },
          },
        ],
      },
      constraints: {
        budgets: { attention: 1 },
        termination: { on: 'room.ack' },
      },
      provenance: { source: 'gev/synergy', sourceHash },
    },
  };
}
