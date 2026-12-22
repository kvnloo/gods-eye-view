import { mountCampaign } from './hud.js';
import { createCastSender, startCastReceiver } from './castRuntime.js';
import { newRoomCode, parseTvMode, tvViewUrl } from './castTargets.js';
for (const file of ['hud', 'screen']) {
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = `/campaign/${file}.css`;
  document.head.append(css);
}
export function start({ data, tv, select, filter, snapshot }) {
  let sender, receiver, dialog, room, origin, status, google, samsung;
  const hud = mountCampaign({
    data,
    tv,
    select,
    filter,
    cast: () =>
      openPicker().catch((e) => {
        if (status) status.textContent = e.message;
      }),
  });
  function command() {
    const { kind, key } = snapshot();
    if (!key) return null;
    const pin = hud.tracked();
    return (
      kind +
      '|' +
      (key.startsWith('circle-') ? 'network' : key) +
      '|' +
      (pin && !pin.startsWith('circle-') ? pin : '')
    );
  }
  if (tv)
    receiver = startCastReceiver({
      tv: parseTvMode(location.search),
      restoreHash(value) {
        const [kind, key, pin] = String(value).split('|');
        if (!['all', 'network', 'field', 'project', 'model'].includes(kind))
          return false;
        const m = data.missions.find((item) =>
          key === 'network' ? item.kind === 'network' : item.id === key,
        );
        if (!m) return false;
        const chip = document.querySelector('.wc-chip.wc-k-' + kind);
        if (chip?.getAttribute('aria-pressed') !== 'true') chip?.click();
        select(m.id, true);
        hud.setTracked(pin);
        return true;
      },
    });
  async function openPicker() {
    if (dialog) {
      dialog.showModal();
      return;
    }
    dialog = document.createElement('dialog');
    dialog.className = 'wc-pair';
    function add(tag, text, action) {
      const n = document.createElement(tag);
      n.textContent = text;
      if (action) n.onclick = action;
      dialog.append(n);
      return n;
    }
    add('h2', 'Play on TV');
    add(
      'p',
      'Open this address on a TV browser on the same Wi-Fi. The full board follows your selection. Contact names and small groups stay on this computer.',
    );
    const address = add('a', 'Opening receiver…');
    address.target = '_blank';
    address.rel = 'noreferrer';
    status = add('p', 'Connecting…');
    add('button', 'Copy address', async () => {
      try {
        await navigator.clipboard.writeText(address.href);
        // i18n-ignore: local English campaign
        status.textContent = 'Address copied';
      } catch {
        address.focus();
      }
    });
    google = add('button', 'Load Google Cast', async () => {
      if (google.dataset.ready) await sender.choose('chromecast');
      else if (await sender.loadCastSdk()) {
        // i18n-ignore: local English campaign
        google.textContent = 'Choose screen';
        google.dataset.ready = 'yes';
        // i18n-ignore: local English campaign
      } else status.textContent = 'Use desktop Chrome or the TV address above.';
    });
    samsung = add('button', 'Start Samsung', () => sender.choose('samsung'));
    samsung.hidden = true;
    add('button', 'Stop sharing', async () => {
      sender?.stop();
      await fetch('/api/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      dialog.close();
      dialog.remove();
      dialog = sender = null;
    });
    add('button', 'Back to globe', () => dialog.close());
    add(
      'small',
      'AirPlay: mirror the TV view, not the private dashboard. Sharing ends after 4 hours or when you stop it.',
    );
    document.body.append(dialog);
    dialog.showModal();
    const response = await fetch('/api/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!response.ok)
      throw new Error('No LAN receiver available. Check Wi-Fi and try again.');
    ({ origin } = await response.json());
    room = newRoomCode();
    address.href = tvViewUrl({ origin, kind: 'cast', room, name: 'GEV' });
    address.textContent = address.href;
    sender = createCastSender({
      snapshotHash: command,
      publish(state) {
        samsung.hidden = !state.config?.samsung?.configured;
        status.textContent =
          // i18n-ignore: local English campaign
          state.error ||
          (state.tv?.age < 5000
            ? 'Receiver connected'
            : state.busy
              ? 'Starting display…'
              : 'Waiting for TV • ' + room.toUpperCase());
      },
    });
    await sender.loadConfig();
    sender.pair(room);
  }
  return {
    hud,
    bridge: {
      destroy() {
        sender?.stop();
        receiver?.stop();
        dialog?.remove();
      },
    },
  };
}
