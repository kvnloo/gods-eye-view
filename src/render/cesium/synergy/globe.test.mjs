import '../../../testSupport/registerDom.mjs';
import { createApp, nextTick } from 'vue';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import SynergyView from '../../../ui/views/SynergyView.vue';
import { loadDeck } from '../../../synergy/synergyDeck.js';
import { reliefGlobe } from './globe.js';

const deck = await loadDeck((name) => readFile('public/synergy/' + name));

function fixture() {
  class Collection {
    values = [];
    add(item) {
      this.values.push(item);
      return item;
    }
    removeAll() {
      this.values = [];
    }
    remove(item) {
      this.values.splice(this.values.indexOf(item), 1);
    }
  }
  const primitives = new Collection();
  const controls = { inertiaZoom: 0.8, inertiaSpin: 0.9 };
  const requests = [];
  const guards = new Set();
  const globe = reliefGlobe(
    {
      viewer: {
        scene: { primitives, screenSpaceCameraController: controls },
        camera: { cancelFlight() {}, setView() {} },
        isDestroyed: () => false,
      },
      dataManager: {
        addVisibilityGuard(guard) {
          guards.add(guard);
          return () => guards.delete(guard);
        },
      },
      requestRender: (reason) => requests.push(reason),
    },
    {
      PointPrimitiveCollection: Collection,
      PolylineCollection: Collection,
      Cartesian3: { fromDegrees: (...coords) => coords },
      Material: { fromType: (_, options) => options },
      Color: { fromCssColorString: (s) => s },
    },
  );
  return { globe, primitives, requests, guards, controls };
}

test('static overlays deduplicate pin updates and release only their own resources', () => {
  const { globe, primitives, requests, guards, controls } = fixture();
  const [points, routes] = primitives.values;
  const other = primitives.add({});
  assert.deepEqual(controls, { inertiaZoom: 0, inertiaSpin: 0 });
  controls.inertiaSpin = 0.6;
  const [guard] = guards;
  assert.ok(guard({ origin: 'smart', enabled: true }));
  for (const origin of ['user', 'voice', 'tool', 'share'])
    assert.equal(guard({ origin, enabled: true }), null);
  assert.equal(guard({ origin: 'smart', enabled: false }), null);
  globe.draw(deck.dossiers, ['sites', 'corridors']);
  globe.draw([...deck.dossiers], ['corridors', 'sites']);
  assert.equal(points.values.length, 6);
  assert.equal(routes.values.length, 3);
  assert.deepEqual(requests, ['synergy-geometry']);
  globe.draw([deck.dossiers[1]], ['sites']);
  assert.equal(points.values.length, 2);
  assert.equal(routes.values.length, 0);
  assert.equal(requests.length, 2);
  globe.clear();
  globe.clear();
  assert.equal(guards.size, 0);
  assert.deepEqual(controls, { inertiaZoom: 0.8, inertiaSpin: 0.6 });
  assert.deepEqual(primitives.values, [other]);
  assert.equal(requests.length, 3);
});

test('mounted desk requests no renders for a minute after the cover clears', async (t) => {
  const { globe, requests } = fixture();
  const cover = document.createElement('div');
  cover.id = 'loading-screen';
  document.body.append(cover);
  const host = document.createElement('div');
  const app = createApp(SynergyView, { deck, connectGlobe: () => globe });
  t.after(() => {
    app.unmount();
    cover.remove();
  });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  app.mount(host);
  assert.deepEqual(requests, []);
  cover.classList.add('hidden');
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  await nextTick();
  assert.deepEqual(requests, ['synergy-geometry', 'synergy-camera']);
  requests.length = 0;
  cover.classList.add('settled');
  t.mock.timers.tick(60000);
  await nextTick();
  assert.deepEqual(requests, []);
  host.querySelectorAll('nav button')[1].click();
  await nextTick();
  assert.deepEqual(requests, ['synergy-geometry', 'synergy-camera']);
});
