import { createApp } from 'vue';
import SynergyView from '../../../ui/views/SynergyView.vue';
import { loadDeck } from '../../../synergy/synergyDeck.js';
import { reliefGlobe } from './globe.js';

async function mount() {
  const host = document.body.appendChild(document.createElement('div'));
  const deck = await loadDeck().catch(() => null);
  function connectGlobe() {
    if (!window.__godsEyeView?.viewer || !window.__CESIUM__) return null;
    // Register the independent Vue host only after core has mounted its views.
    host.dataset.gevView = 'synergy';
    return reliefGlobe(window.__godsEyeView, window.__CESIUM__);
  }
  const app = createApp(SynergyView, { deck, connectGlobe });
  app.mount(host);
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) {
      app.unmount();
      host.remove();
    }
  });
}
if (new URLSearchParams(location.search).get('synergy') === '1') void mount();
