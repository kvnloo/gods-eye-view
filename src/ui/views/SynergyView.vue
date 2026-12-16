<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { deskText } from '../../synergy/messages.js';
import UiButton from '../kit/UiButton.vue';
import UiSelect from '../kit/UiSelect.js';
import { connectRoom } from '../../synergy/rippleGroupFlow.js';
import {
  claimLease,
  glassPane,
  taskBundle,
} from '../../synergy/taskDispatch.js';

const props = defineProps({ deck: Object, connectGlobe: Function });
const current = ref('harvey'),
  layers = ref(['sites', 'corridors']),
  pins = ref({}),
  peers = ref(new Map());
const mode = ref('local'),
  status = ref(''),
  intent = ref(null),
  collapsed = ref(false),
  ready = ref(false);
const issue = ref(''),
  claimant = ref(''),
  base = ref(''),
  notice = ref('');
const dossier = computed(() =>
  props.deck?.dossiers.find((d) => d.id === current.value),
);
const evidence = computed(() => [
  ['L4', 'Algorithmic', 'HUM-15 model'],
  [
    'L3',
    'Collective story',
    dossier.value.observers.includes('agency') ? 'FEMA + OSM' : 'OSM map only',
  ],
  ['L2', 'Language', 'No testimony'],
  ['L1', 'Perception', 'No field report'],
  ['L0', 'Physical ground', 'Synthetic only'],
]);
let room,
  globe,
  coverObserver,
  last = 0;
const expiry = new Map();
function draw() {
  globe?.draw(
    props.deck.dossiers.filter(
      (d) => d.id === current.value || pins.value[d.id],
    ),
    layers.value,
  );
}
function change(key, value, actor) {
  if (key === 'focus') {
    current.value = value;
    draw();
    globe?.focus(dossier.value);
  }
  if (key === 'layers') {
    layers.value = value;
    draw();
  }
  if (key.startsWith('pin/')) {
    pins.value[key.slice(4)] = value;
    draw();
  }
  if (key === 'viewport') globe?.go(value);
  if (key === 'intent') intent.value = value;
  if (key === 'presence' && actor !== room?.actor) {
    peers.value.set(actor, value);
    if (mode.value === 'local') return;
    clearTimeout(expiry.get(actor));
    expiry.set(actor, setTimeout(() => {
      peers.value.delete(actor);
      expiry.delete(actor);
    }, 15000));
  }
}
function presence(peerId, cursor, kind = 'human') {
  return {
    peerId,
    kind,
    name: kind === 'human' ? 'Peer ' + peerId.slice(0, 4) : 'Demo agent',
    color: '#54edc9',
    cursor,
    selection: [current.value],
    viewport: globe?.read() ?? null,
    status: { text: current.value },
    headsDown: false,
  };
}
function disconnect() {
  room?.close();
  for (const timer of expiry.values()) clearTimeout(timer);
  expiry.clear();
  peers.value.clear();
}
function connect() {
  disconnect();
  status.value = mode.value === 'relay' ? 'connecting' : '';
  room = connectRoom(mode.value, change, (s) => (status.value = s));
  if (mode.value === 'local')
    room.receive({
      type: 'gev.room.v1',
      actor: 'demo',
      clock: 1,
      key: 'presence',
      value: presence('demo', { x: 0.82, y: 0.06 }, 'agent'),
    });
}
function pointer(e) {
  if (!room || mode.value === 'local' || Date.now() - last < 90) return;
  last = Date.now();
  room.publish(
    'presence',
    presence(room.actor, {
      x: e.clientX / innerWidth,
      y: e.clientY / innerHeight,
    }),
  );
}
function decision(e) {
  room.decision(e.detail);
}
function toggle(layer) {
  room.publish(
    'layers',
    layers.value.includes(layer)
      ? layers.value.filter((l) => l !== layer)
      : [...layers.value, layer],
  );
}
function handoff() {
  window.dispatchEvent(
    new CustomEvent('civ:glass-pane', { detail: glassPane(dossier.value) }),
  );
  notice.value = 'Policy pane emitted on this page.';
}
function download() {
  let claim = null;
  if (issue.value || claimant.value || base.value) {
    try {
      claim = claimLease(Number(issue.value), claimant.value, base.value);
    } catch {
      notice.value =
        'Enter an issue, GitHub login and full synergy-tasks base SHA.';
      return;
    }
  }
  const data = taskBundle(dossier.value, props.deck.bundle, claim);
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = 'hum15-' + current.value + '-task.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notice.value = 'Draft exported. No claim submitted.';
}
onMounted(() => {
  if (!props.deck) return;
  connect();
  window.addEventListener('gev:jev-shadow', decision);
  window.addEventListener('pointermove', pointer);
  const cover = document.getElementById('loading-screen');
  function start() {
    if (cover && !cover.classList.contains('hidden')) return;
    globe = props.connectGlobe?.();
    if (!globe) return;
    coverObserver?.disconnect();
    draw();
    globe.focus(dossier.value);
    ready.value = true;
  }
  if (cover) {
    coverObserver = new MutationObserver(start);
    coverObserver.observe(cover, { attributeFilter: ['class'] });
  }
  start();
});
onBeforeUnmount(() => {
  coverObserver?.disconnect();
  disconnect();
  globe?.clear();
  window.removeEventListener('pointermove', pointer);
  window.removeEventListener('gev:jev-shadow', decision);
});
</script>
<template>
  <aside
    class="synergy"
    :data-ready="ready"
    :aria-label="deskText('Synergy relief desk')"
  >
    <header
      ><strong translate="no">SYNERGY / HUM-15</strong
      ><UiButton
        @click="collapsed = !collapsed"
        :label="deskText('Toggle desk')"
        >{{ collapsed ? '+' : '−' }}</UiButton
      ></header
    >
    <template v-if="!collapsed">
      <p v-if="!deck" role="alert">{{
        deskText('Cannot verify the HUM-15 data. Relief review is unavailable.')
      }}</p>
      <template v-else>
        <nav
          ><UiButton
            v-for="d in deck.dossiers"
            :key="d.id"
            :pressed="d.id === current"
            @click="room.publish('focus', d.id)"
            >{{ pins[d.id] ? '◆ ' : '' }}{{ d.id }}</UiButton
          ></nav
        >
        <h2>{{ dossier.end.name }}</h2>
        <p translate="no"
          >{{ dossier.start.name }} → {{ dossier.end.name }} ·
          {{ dossier.km.toFixed(1) }} km</p
        >
        <p class="warning">{{
          deskText('Simulation only · no field observations')
        }}</p>
        <div class="metric"
          ><b>{{ dossier.p95.toFixed(1) }}%</b>
          {{ deskText('p95 unmet need · theater') }}</div
        >
        <section
          ><div v-for="[tier, name, value] in evidence" :key="tier" class="tier"
            ><code>{{ tier }}</code
            ><span>{{ deskText(name) }}</span
            ><small>{{ deskText(value) }}</small></div
          ></section
        >
        <p
          >{{ deskText('Independent roots') }} ·
          {{ dossier.score.independentRoots }} /
          {{
            dossier.score.canTriangulate
              ? deskText('Triangulated')
              : deskText('Unconfirmed')
          }}<br />{{ deskText(dossier.score.verdict) }}</p
        >
        <nav
          ><UiButton
            :pressed="!!pins[current]"
            @click="room.publish('pin/' + current, !pins[current])"
            >{{ deskText('Pin') }}</UiButton
          >
          <UiButton
            v-for="layer in ['sites', 'corridors']"
            :key="layer"
            :pressed="layers.includes(layer)"
            @click="toggle(layer)"
            >{{ deskText(layer) }}</UiButton
          ></nav
        >
        <section>
          <label
            >{{ deskText('Room') }}
            <UiSelect
              :model-value="mode"
              @update:model-value="
                mode = $event;
                connect();
              "
              ><option value="local">{{ deskText('Offline demo') }}</option
              ><option value="tabs">{{ deskText('Shared tabs') }}</option
              ><option value="relay">{{
                deskText('WebSocket relay')
              }}</option></UiSelect
            ></label
          >
          <UiButton
            :disabled="!ready"
            @click="room.publish('viewport', globe.read())"
            >{{ deskText('Share view') }}</UiButton
          >
          <p v-if="status">{{ deskText(status) }}</p>
          <p v-if="intent"
            >{{ deskText('JEV suggestion') }} · {{ intent.label }}
            {{ Math.round(intent.confidence * 100) }}%</p
          >
        </section>
        <details
          ><summary>{{ deskText('Optional 72 h claim draft') }}</summary
          ><input
            v-model="issue"
            :placeholder="deskText('Issue number')"
            :aria-label="deskText('Issue number')" /><input
            v-model="claimant"
            :placeholder="deskText('GitHub login')"
            :aria-label="deskText('GitHub login')" /><input
            v-model="base"
            :placeholder="deskText('Base SHA')"
            :aria-label="deskText('Base SHA')"
        /></details>
        <nav
          ><UiButton class="export" @click="download">{{
            deskText('Export task + receipt')
          }}</UiButton
          ><UiButton @click="handoff">{{
            deskText('Send to Civ')
          }}</UiButton></nav
        >
        <p aria-live="polite" v-if="notice">{{ deskText(notice) }}</p>
        <small translate="no"
          ><a href="https://www.openstreetmap.org/copyright"
            >© OpenStreetMap contributors</a
          >
          · FEMA NFHL</small
        >
      </template>
    </template>
  </aside>
  <template v-if="!collapsed"
    ><span
      v-for="[id, p] in peers"
      :key="id"
      class="peer"
      :style="{ left: p.cursor.x * 100 + '%', top: p.cursor.y * 100 + '%' }"
      >↖ {{ p.kind }} · {{ p.name }}</span
    ></template
  >
</template>
<style scoped>
.synergy,
.peer {
  position: fixed;
  z-index: 950;
  color: #e2eef3;
  background: #09141d;
  border: 1px solid #35505c;
  border-radius: 12px;
  font:
    13px/1.45 Inter,
    sans-serif;
  box-shadow: 0 8px 28px #0006;
}
.synergy {
  right: 16px;
  top: 74px;
  width: min(324px, calc(20vw - 16px));
  contain: layout paint;
  box-sizing: border-box;
  padding: 14px;
  max-height: calc(100dvh - 140px);
  overflow: auto;
}
@media (max-width: 1450px) {
  .synergy {
    inset: auto 12px 8px auto;
    width: min(400px, calc(100vw - 24px));
    max-height: calc(20dvh - 8px);
    padding: 8px 12px;
  }
}
.peer {
  pointer-events: none;
  padding: 4px 8px;
  color: #66ead1;
  font-size: 11px;
}
header,
nav,
.tier,
section {
  display: flex;
  align-items: center;
  gap: 6px;
}
header {
  justify-content: space-between;
  color: #66ead1;
  letter-spacing: 0.12em;
  font-size: 11px;
}
section {
  flex-wrap: wrap;
  border-block: 1px solid #273e49;
  margin: 10px 0;
  padding: 10px 0;
  justify-content: space-between;
}
nav {
  margin: 10px 0;
}
.synergy button,
select,
input {
  border: 1px solid #36505e;
  border-radius: 5px;
  padding: 6px;
  background: #15232e;
  color: inherit;
  font: inherit;
  text-transform: capitalize;
  cursor: pointer;
}
nav button {
  flex: auto;
}
.synergy button:hover,
.synergy button[aria-pressed='true'],
.synergy .export {
  background: #66ead1;
  color: #07141c;
}
h2,
p {
  margin: 6px 0;
}
h2 {
  font-size: 22px;
}
.warning {
  color: #ffc281;
}
.metric b {
  font-size: 24px;
  color: #66ead1;
}
.tier {
  width: 100%;
}
code {
  color: #66ead1;
  background: #143333;
  padding: 1px 5px;
  border-radius: 4px;
}
small,
a {
  color: #adbfcc;
}
.tier small {
  margin-left: auto;
}
summary {
  cursor: pointer;
}
input {
  width: 43%;
  text-transform: none;
}
</style>
