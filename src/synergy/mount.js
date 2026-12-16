import { createApp } from 'vue';
import SynergyView from '../ui/views/SynergyView.vue';
import { loadDeck } from './synergyDeck.js';

async function mount() {
  const host = document.body.appendChild(document.createElement('div'));
  const deck = await loadDeck().catch(() => null);
  const app = createApp(SynergyView, { deck });
  app.mount(host);
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) app.unmount();
  });
}
if (new URLSearchParams(location.search).get('synergy') === '1') void mount();
