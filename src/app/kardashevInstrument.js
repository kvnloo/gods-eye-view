import { t } from '../i18n/index.js';
// Kardashev replay instrument: compact in-globe HUD. DOM built with createElement/textContent only.
export const palette = {
  low: '#2b6cb0',
  mid: '#e0b84a',
  high: '#e5484d',
  bus: '#7dd3fc',
  repair: '#f0a5ff',
  win: '#34d399',
  loss: '#f87171',
  tie: '#94a3b8',
};

const CSS_ID = 'k-instrument-css';
const SPEEDS = [1, 2, 4];
const STEPS = ['Data', 'Octave selection', 'Checks', 'Controlled redispatch'];

function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  if (attrs)
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else n.setAttribute(k, v);
    }
  for (const c of kids) if (c != null) n.append(c);
  return n;
}
const fmt = (v, d = 0) =>
  Number.isFinite(v)
    ? v.toLocaleString('en-US', { maximumFractionDigits: d })
    : '—';
const sgn = (v, d = 1) =>
  Number.isFinite(v) ? (v > 0 ? '+' : '') + v.toFixed(d) : '—';

function loadCss() {
  if (document.getElementById(CSS_ID)) return;
  const href = new URL('./instrument.css', import.meta.url).href;
  const l = el('link', { id: CSS_ID, rel: 'stylesheet', href });
  document.head.append(l);
}

export function mountKardashev({ data, state, select }) {
  loadCss();
  let st = { view: 'grid', plan: 0, frame: 0, ...state };
  let playing = false,
    timer = null,
    speed = 1,
    evOpen = false,
    collapsed = false;
  const plans = data?.plans || [];
  const world = data?.world || [];
  const evidence = data?.evidence || [];
  const control = data?.control;
  const maxFrame = () =>
    Math.max(
      0,
      (st.view === 'world' ? world.length : plans[0]?.frames?.length || 0) - 1,
    );

  const root = el('div', { class: 'k-root', 'data-k-root': '' });
  root.dataset.view = st.view;

  // header
  const title = el(
    'div',
    { class: 'k-title' },
    el('b', { text: 'Kardashev Engine' }),
    el('span', { class: 'k-sim', text: 'simulated, not measured' }),
  );
  const btnCollapse = el('button', {
    class: 'k-icon',
    type: 'button',
    'aria-label': 'Collapse panel',
    'data-k-action': 'collapse',
    text: '–',
  });
  const head = el('div', { class: 'k-head' }, title, btnCollapse);

  // view toggle + plan toggle
  const bWorld = el('button', {
    type: 'button',
    'data-k-action': 'world',
    text: 'World',
  });
  const bGrid = el('button', {
    type: 'button',
    'data-k-action': 'grid',
    text: 'Nigeria',
  });
  const viewSeg = el(
    'div',
    { class: 'k-seg', role: 'group', 'aria-label': 'View' },
    bWorld,
    bGrid,
  );
  const b0 = el('button', {
    type: 'button',
    'data-k-action': 'plan0',
    text: plans[0]?.name || 'Plan 0',
  });
  const b1 = el('button', {
    type: 'button',
    'data-k-action': 'plan1',
    text: plans[1]?.name || 'Plan 1',
  });
  const planSeg = el(
    'div',
    { class: 'k-seg k-planseg', role: 'group', 'aria-label': 'Plan' },
    b0,
    b1,
  );
  const row1 = el('div', { class: 'k-row' }, viewSeg, planSeg);

  // body: readout
  const readout = el('div', { class: 'k-readout', 'aria-live': 'polite' });

  // transport
  const bPlay = el('button', {
    class: 'k-play',
    type: 'button',
    'data-k-action': 'play',
    'aria-label': 'Play',
    text: '▶',
  });
  const range = el('input', {
    type: 'range',
    min: '0',
    max: String(maxFrame()),
    step: '1',
    value: '0',
    'data-k-seek': '',
    'aria-label': 'Time',
  });
  const bSpeed = el('button', {
    class: 'k-speed',
    type: 'button',
    'data-k-action': 'speed',
    'aria-label': 'Speed',
    text: '1×',
  });
  const clock = el('div', { class: 'k-clock' });
  const transport = el(
    'div',
    { class: 'k-row k-transport' },
    bPlay,
    range,
    bSpeed,
  );

  // legend
  const legend = el('div', { class: 'k-legend' });

  // evidence
  const bEv = el('button', {
    class: 'k-ev-toggle',
    type: 'button',
    'data-k-action': 'evidence',
    'aria-expanded': 'false',
    text: t('Details'),
  });
  const evBody = el('div', { class: 'k-ev', hidden: '' });

  const panel = el(
    'div',
    { class: 'k-panel' },
    row1,
    readout,
    clock,
    transport,
    legend,
    bEv,
    evBody,
  );
  root.append(head, panel);
  document.body.append(root);

  function swatch(color, label) {
    const s = el('span', { class: 'k-sw' });
    s.style.setProperty('--c', color);
    s.append(el('i'), document.createTextNode(label));
    return s;
  }
  function renderLegend() {
    legend.replaceChildren();
    if (st.view === 'world') {
      legend.append(
        swatch(palette.win, 'gain'),
        swatch(palette.loss, 'loss'),
        swatch(palette.tie, 'tie'),
        el('span', {
          class: 'k-note',
          text: 'country: local vs common renewables',
        }),
      );
    } else {
      legend.append(
        swatch(palette.low, 'DC line < 50%'),
        swatch(palette.mid, '50–<98%'),
        swatch(palette.high, '≥98%'),
        swatch(palette.bus, 'large pin ≥100 MW wind + solar'),
        el('span', { class: 'k-note', text: 'DC flows · AC checks only' }),
      );
    }
  }

  function stat(label, value, cls) {
    return el(
      'div',
      { class: 'k-stat' + (cls ? ' ' + cls : '') },
      el('span', { class: 'k-l', text: label }),
      el('b', { class: 'k-v', text: value }),
    );
  }
  function bar(frac, color) {
    const b = el('div', { class: 'k-bar' });
    const f = el('i');
    f.style.width = Math.max(0, Math.min(1, frac)) * 100 + '%';
    f.style.background = color;
    b.append(f);
    return b;
  }

  function planCard(i, f, ref) {
    const p = plans[i];
    const card = el('div', { class: 'k-card' + (i === st.plan ? ' on' : '') });
    card.append(
      el(
        'div',
        { class: 'k-card-h' },
        el('b', { text: p?.name || `Plan ${i}` }),
        el('span', {
          class: 'k-badge ac-' + (f?.ac || 'na'),
          text: f?.ac ? `AC ${f.ac}` : 'no data',
        }),
      ),
    );
    if (f) {
      card.append(
        el(
          'div',
          { class: 'k-kv' },
          el('span', { text: 'Demand' }),
          el('b', { text: fmt(f.demand) + ' MW' }),
        ),
        el(
          'div',
          { class: 'k-kv' },
          el('span', { text: 'Renewables' }),
          el('b', { text: fmt(f.renewables) + ' MW' }),
        ),
        bar(ref ? f.renewables / ref : 0, palette.win),
        el(
          'div',
          { class: 'k-kv' },
          el('span', { text: 'Peak line load' }),
          el('b', { text: fmt(f.peakPct, 1) + '%' }),
        ),
        bar(
          f.peakPct / 100,
          f.peakPct >= 98
            ? palette.high
            : f.peakPct >= 50
              ? palette.mid
              : palette.low,
        ),
      );
      const labels = {
        none: 'Within limits',
        wrong_side: 'Reactive limit vs voltage',
        not_converged: 'No convergence',
        voltage: 'Voltage',
        over70: 'Line limit',
        slack_p: 'Balancing power',
      };
      if (f.reason)
        card.append(
          el('div', {
            class: 'k-reason',
            text: f.reason
              .split(',')
              .map((k) => labels[k] ?? k)
              .join(' · '),
          }),
        );
    }
    return card;
  }

  function renderGrid() {
    const fa = plans[0]?.frames?.[st.frame],
      fb = plans[1]?.frames?.[st.frame];
    const ref =
      Math.max(
        fa?.demand || 0,
        fb?.demand || 0,
        fa?.renewables || 0,
        fb?.renewables || 0,
      ) || 1;
    readout.replaceChildren(
      el(
        'div',
        { class: 'k-cards' },
        planCard(0, fa, ref),
        planCard(1, fb, ref),
      ),
    );
    const d = fa && fb ? fa.renewables - fb.renewables : NaN;
    if (Number.isFinite(d))
      readout.append(
        el('div', {
          class: 'k-delta',
          text: `Renewable output: ${sgn(d, 0)} MW · Octave vs Nominal LP`,
        }),
      );
    const c = control.checks;
    const repair = fa.repair;
    readout.append(
      el(
        'div',
        { class: 'k-checks' },
        el('b', {
          text: `Octave · AC checks passed out of ${c.repaired} hours`,
        }),
        el('div', {
          text: `${c.fixed} fixed → ${c.bounded} redispatched → ${c.repaired} with targeted solar cuts`,
        }),
        el('div', {
          text: repair
            ? `This hour: cut ${fmt(repair.cutMW, 2)} MW at bus ${repair.bus}${st.plan === 0 ? ' (pink)' : ''}.`
            : 'This hour: redispatch passed without extra cuts.',
        }),
      ),
    );
    clock.textContent =
      fa?.time.replace('T', ' ').replace('Z', ':00 UTC') || '';
  }

  function renderWorld() {
    const w = world[st.frame];
    readout.replaceChildren();
    if (!w) {
      clock.textContent = '';
      return;
    }
    const tot = w.positive + w.negative + w.tied || 1;
    const split = el('div', { class: 'k-split' });
    for (const [n, c] of [
      [w.positive, palette.win],
      [w.tied, palette.tie],
      [w.negative, palette.loss],
    ]) {
      const s = el('i');
      s.style.flex = String(n);
      s.style.background = c;
      split.append(s);
    }
    readout.append(
      el('div', { class: 'k-world-h', text: w.label }),
      el(
        'div',
        { class: 'k-stats' },
        stat('gain', fmt(w.positive), 'win'),
        stat('tie', fmt(w.tied), 'tie'),
        stat('loss', fmt(w.negative), 'loss'),
        stat('mean', sgn(w.meanPP) + ' pp'),
      ),
      split,
      el('div', {
        class: 'k-note',
        text: `${fmt(tot)} countries · pp = change in demand served, local vs common renewables mix`,
      }),
    );
    const cs = (w.countries || []).filter((c) => Number.isFinite(c.gainPP));
    const top = [...cs].sort((a, b) => b.gainPP - a.gainPP);
    const list = (arr) => {
      const ul = el('ul', { class: 'k-list' });
      for (const c of arr)
        ul.append(
          el(
            'li',
            {},
            el('span', { text: c.name }),
            el('b', { text: sgn(c.gainPP) + ' pp' }),
          ),
        );
      return ul;
    };
    if (cs.length >= 2)
      readout.append(
        el(
          'div',
          { class: 'k-extremes' },
          list(top.slice(0, 3)),
          list(top.slice(-3).reverse()),
        ),
      );
    clock.textContent = w.label;
  }

  function renderEvidence() {
    evBody.replaceChildren();
    const ol = el('ol', { class: 'k-steps' });
    STEPS.forEach((s, i) => {
      const e = evidence[i];
      const li = el(
        'li',
        {},
        el('span', { class: 'k-step-n', text: String(i + 1) }),
        el(
          'div',
          {},
          el('b', { text: e?.title ? `${s} — ${e.title}` : s }),
          e?.detail ? el('p', { text: e.detail }) : null,
        ),
      );
      if (i === 3 && control) {
        const extra = [];
        if (Number.isFinite(control.savedPct))
          extra.push(`${fmt(control.savedPct, 2)}% less direct CO₂`);
        if (Number.isFinite(control.servedMWh))
          extra.push(`served ${fmt(control.servedMWh)} MWh`);
        if (Number.isFinite(control.replays))
          extra.push(`${fmt(control.replays)} replays`);
        const h = control.hours?.[st.frame];
        if (st.view === 'grid' && h)
          extra.push(
            `this hour: ${fmt(h.savedTonnes, 1)} t saved, losses ${sgn(h.extraLossMWh, 2)} MWh`,
          );
        if (extra.length)
          li.lastChild.append(
            el('p', { class: 'k-ctl', text: extra.join(' · ') }),
          );
        li.lastChild.append(
          el('p', {
            class: 'k-note',
            text: 'Octave-only controls, a separate later experiment; not drawn as map flows.',
          }),
        );
      }
      ol.append(li);
    });
    evBody.append(ol);
    // extra evidence beyond the four stages
    if (evidence.length > 4) {
      const more = el(
        'details',
        { class: 'k-more' },
        el('summary', { text: `${evidence.length - 4} more` }),
      );
      for (const e of evidence.slice(4))
        more.append(
          el(
            'p',
            {},
            el('b', { text: e.title + ': ' }),
            document.createTextNode(e.detail || ''),
          ),
        );
      evBody.append(more);
    }
  }

  function render() {
    root.dataset.view = st.view;
    root.classList.toggle('k-collapsed', collapsed);
    btnCollapse.textContent = collapsed ? '+' : '–';
    btnCollapse.setAttribute(
      'aria-label',
      collapsed ? t('Expand panel') : t('Collapse panel'),
    );
    for (const [b, on] of [
      [bWorld, st.view === 'world'],
      [bGrid, st.view === 'grid'],
      [b0, st.plan === 0],
      [b1, st.plan === 1],
    ]) {
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    planSeg.hidden = st.view === 'world';
    const mf = maxFrame();
    if (range.max !== String(mf)) range.max = String(mf);
    range.value = String(Math.min(st.frame, mf));
    range.style.setProperty('--p', mf ? (st.frame / mf) * 100 + '%' : '0%');
    bPlay.textContent = playing ? '❚❚' : '▶';
    bPlay.setAttribute('aria-label', playing ? t('Pause') : t('Play'));
    bSpeed.textContent = speed + '×';
    bEv.setAttribute('aria-expanded', String(evOpen));
    bEv.textContent = `${t('Details')} ${evOpen ? '▾' : '▸'}`;
    evBody.hidden = !evOpen;
    renderLegend();
    if (st.view === 'world') renderWorld();
    else renderGrid();
    if (evOpen) renderEvidence();
  }

  function stop() {
    playing = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }
  function start() {
    stop();
    playing = true;
    timer = setInterval(
      () => {
        const mf = maxFrame();
        select({ frame: st.frame >= mf ? 0 : st.frame + 1 });
      },
      (st.view === 'world' ? 1100 : 450) / speed,
    );
    render();
  }

  root.addEventListener('click', (ev) => {
    const t = ev.target.closest('[data-k-action]');
    if (!t) return;
    switch (t.dataset.kAction) {
      case 'world':
        select({
          view: 'world',
          frame: Math.min(st.frame, Math.max(0, world.length - 1)),
        });
        break;
      case 'grid':
        select({
          view: 'grid',
          frame: Math.min(
            st.frame,
            Math.max(0, (plans[0]?.frames?.length || 1) - 1),
          ),
        });
        break;
      case 'plan0':
        select({ plan: 0 });
        break;
      case 'plan1':
        select({ plan: 1 });
        break;
      case 'play':
        playing ? (stop(), render()) : start();
        break;
      case 'speed':
        speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
        if (playing) start();
        else render();
        break;
      case 'evidence':
        stop();
        evOpen = !evOpen;
        render();
        panel.scrollTop = evOpen ? bEv.offsetTop - panel.offsetTop : 0;
        break;
      case 'collapse':
        stop();
        collapsed = !collapsed;
        render();
        break;
    }
  });
  range.addEventListener('input', () => {
    stop();
    select({ frame: Number(range.value) });
  });
  const onKey = (e) => {
    if (
      /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName) &&
      e.target !== range
    )
      return;
    if (e.target?.isContentEditable) return;
    if (e.key === ' ' && e.target === document.body) {
      e.preventDefault();
      playing ? (stop(), render()) : start();
    } else if (e.key === 'ArrowRight' && e.target === range) return;
  };
  document.addEventListener('keydown', onKey);
  // stop pointer events leaking into globe picking
  for (const ev of ['pointerdown', 'wheel', 'dblclick'])
    root.addEventListener(ev, (e) => e.stopPropagation());

  render();
  return {
    update(next) {
      const viewChanged = next.view !== st.view;
      st = { ...st, ...next };
      if (viewChanged && playing) start();
      else render();
    },
    destroy() {
      stop();
      document.removeEventListener('keydown', onKey);
      root.remove();
      document.getElementById(CSS_ID)?.remove();
    },
  };
}
