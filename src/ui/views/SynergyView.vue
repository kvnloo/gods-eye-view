<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { t, msg } from '../../i18n/index.js';
import UiButton from '../kit/UiButton.vue';
import { connectRoom } from '../../synergy/rippleGroupFlow.js';
import {
  claimLease,
  glassPane,
  taskBundle,
} from '../../synergy/taskDispatch.js';
import { reliefGlobe } from '../../synergy/globe.js';

const props = defineProps({ deck: Object });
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
  ['L4', msg('Algorithmic'), msg('HUM-15 model')],
  [
    'L3',
    msg('Collective story'),
    dossier.value.observers.includes('agency')
      ? msg('FEMA + OSM')
      : msg('OSM map only'),
  ],
  ['L2', msg('Language'), msg('No testimony')],
  ['L1', msg('Perception'), msg('No field report')],
  ['L0', msg('Physical ground'), msg('Synthetic only')],
]);
let room,
  globe,
  waiting,
  expiry,
  last = 0;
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
  if (key === 'presence' && actor !== room?.actor)
    peers.value.set(actor, { ...value, seen: Date.now() });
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
    status: { text: 'Review' },
    headsDown: false,
  };
}
function connect() {
  room?.close();
  peers.value.clear();
  status.value = mode.value === 'relay' ? 'connecting' : '';
  room = connectRoom(mode.value, change, (s) => (status.value = s));
  if (mode.value === 'local')
    room.receive({
      type: 'gev.room.v1',
      actor: 'demo',
      clock: 1,
      key: 'presence',
      value: presence('demo', { x: 0.55, y: 0.44 }, 'agent'),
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
  notice.value = msg('Policy pane emitted on this page.');
}
function download() {
  let claim = null;
  if (issue.value || claimant.value || base.value) {
    try {
      claim = claimLease(Number(issue.value), claimant.value, base.value);
    } catch {
      notice.value = msg(
        'Enter an issue, GitHub login and full synergy-tasks base SHA.',
      );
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
  notice.value = msg('Draft exported. No claim submitted.');
}
onMounted(() => {
  if (!props.deck) return;
  connect();
  window.addEventListener('gev:jev-shadow', decision);
  window.addEventListener('pointermove', pointer);
  expiry = setInterval(() => {
    for (const [id, p] of peers.value)
      if (id !== 'demo' && Date.now() - p.seen > 15000) peers.value.delete(id);
  }, 5000);
  waiting = setInterval(() => {
    if (
      !window.__godsEyeView?.viewer ||
      !window.__CESIUM__ ||
      !document.querySelector('#loading-screen.hidden')
    )
      return;
    clearInterval(waiting);
    globe = reliefGlobe(window.__godsEyeView, window.__CESIUM__);
    draw();
    globe.focus(dossier.value);
    ready.value = true;
  }, 100);
});
onBeforeUnmount(() => {
  clearInterval(waiting);
  clearInterval(expiry);
  room?.close();
  globe?.clear();
  window.removeEventListener('pointermove', pointer);
  window.removeEventListener('gev:jev-shadow', decision);
});
</script>
<template>
  <aside
    class="synergy"
    :data-ready="ready"
    :aria-label="t('Synergy relief desk')"
  >
    <header
      ><strong>SYNERGY / HUM-15</strong
      ><UiButton @click="collapsed = !collapsed" :label="t('Toggle desk')">{{
        collapsed ? '+' : '−'
      }}</UiButton></header
    >
    <template v-if="!collapsed">
      <p v-if="!deck" role="alert">{{
        t('Cannot verify the HUM-15 data. Relief review is unavailable.')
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
        <p
          >{{ dossier.start.name }} → {{ dossier.end.name }} ·
          {{ dossier.km.toFixed(1) }} km</p
        >
        <p class="warning">{{
          t('Simulation only · no field observations')
        }}</p>
        <div class="metric"
          ><b>{{ dossier.p95.toFixed(1) }}%</b>
          {{ t('p95 unmet need · theater') }}</div
        >
        <section
          ><div v-for="[tier, name, value] in evidence" :key="tier" class="tier"
            ><code>{{ tier }}</code
            ><span>{{ t(name) }}</span
            ><small>{{ t(value) }}</small></div
          ></section
        >
        <p
          >{{ t('Independent roots') }} · {{ dossier.score.independentRoots }} /
          {{
            dossier.score.canTriangulate ? t('Triangulated') : t('Unconfirmed')
          }}<br />{{ t(dossier.score.verdict) }}</p
        >
        <nav
          ><UiButton
            :pressed="!!pins[current]"
            @click="room.publish('pin/' + current, !pins[current])"
            >{{ t('Pin') }}</UiButton
          >
          <UiButton
            v-for="layer in ['sites', 'corridors']"
            :key="layer"
            :pressed="layers.includes(layer)"
            @click="toggle(layer)"
            >{{ t(layer) }}</UiButton
          ></nav
        >
        <section>
          <label
            >{{ t('Room') }}
            <select v-model="mode" @change="connect"
              ><option value="local">{{ t('Offline demo') }}</option
              ><option value="tabs">{{ t('Shared tabs') }}</option
              ><option value="relay">{{ t('WebSocket relay') }}</option></select
            ></label
          >
          <UiButton
            :disabled="!ready"
            @click="room.publish('viewport', globe.read())"
            >{{ t('Share view') }}</UiButton
          >
          <p v-if="status">{{ t(status) }}</p>
          <p v-if="intent"
            >{{ t('JEV suggestion') }} · {{ intent.label }}
            {{ Math.round(intent.confidence * 100) }}%</p
          >
        </section>
        <details
          ><summary>{{ t('Optional 72 h claim draft') }}</summary
          ><input
            v-model="issue"
            :placeholder="t('Issue number')"
            :aria-label="t('Issue number')" /><input
            v-model="claimant"
            :placeholder="t('GitHub login')"
            :aria-label="t('GitHub login')" /><input
            v-model="base"
            :placeholder="t('Base SHA')"
            :aria-label="t('Base SHA')"
        /></details>
        <nav
          ><UiButton class="export" @click="download">{{
            t('Export task + receipt')
          }}</UiButton
          ><UiButton @click="handoff">{{ t('Send to Civ') }}</UiButton></nav
        >
        <p aria-live="polite" v-if="notice">{{ t(notice) }}</p>
        <small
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
  background: #09141df5;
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
  width: min(324px, calc(100vw - 32px));
  box-sizing: border-box;
  padding: 14px;
  max-height: calc(100dvh - 140px);
  overflow: auto;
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
