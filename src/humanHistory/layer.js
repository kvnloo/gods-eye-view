/**
 * Human history atlas: a year slider over the globe that draws the polities
 * of that year, the migrations and religious spread under way, and the
 * battles, wars and epidemics near it.
 *
 * Opt-in with `?history=1`. It draws through the renderer's ports
 * (`render/contract`), takes clicks and hovers from the one input
 * dispatcher, and the returned function removes everything it made.
 */
import './atlas.css';
import { fromDegrees } from '../geo/ellipsoid.js';
import { inputFor } from '../input/dispatcher.js';
import { t } from '../i18n/index.js';
import { cameraOf, canvasOf, drawOf, queryOf } from '../render/rendererOf.js';
import eventsBundle from './events.json';
import routesBundle from './routes.json';
import {
  BASEMAP_REPO,
  SLIDER_STEPS,
  bordersFromGeoJson,
  outlinesOf,
  eventsAt,
  formatYear,
  routeProgress,
  sliderToYear,
  snapshotFor,
  snapshotUrl,
  yearToSlider,
} from './model.js';

const START_YEAR = 1500;
const PLAY_STEP = 2; // slider steps per animation frame
const SET = {
  borders: 'human-history:borders',
  outlines: 'human-history:outlines',
  routes: 'human-history:routes',
  events: 'human-history:events',
};
const KIND = {
  battle: { color: '#ff5a4f', label: () => t('Battle') },
  siege: { color: '#ff9f43', label: () => t('Siege') },
  war: { color: '#ff2e63', label: () => t('War') },
  epidemic: { color: '#b4ff4f', label: () => t('Epidemic') },
};
const ROUTE = {
  people: { color: '#4fd8ff', label: () => t('Migration') },
  religion: { color: '#ffd84f', label: () => t('Religious spread') },
};

/** `#rrggbb` at `alpha`, as the contract's [r, g, b, a]. */
function rgba(hex, alpha = 1) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [
    ((n >> 16) & 255) / 255,
    ((n >> 8) & 255) / 255,
    (n & 255) / 255,
    alpha,
  ];
}

function element(doc, tag, attributes = {}, text) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(attributes))
    node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function link(doc, href, text) {
  return element(
    doc,
    'a',
    { href, target: '_blank', rel: 'noopener noreferrer' },
    text,
  );
}

export function mountHumanHistoryAtlas({ viewer, document: doc = document }) {
  const draw = drawOf(viewer);
  const input = inputFor(viewer);
  const layers = { borders: true, people: true, religion: true, events: true };
  let disposed = false;

  const borders = draw.shapes({ id: SET.borders, clampTo: 'both' });
  const outlineSet = draw.lines({ id: SET.outlines, clampTo: 'both' });
  const routeSet = draw.lines({ id: SET.routes, clampTo: 'both' });
  const eventSet = draw.points({
    id: SET.events,
    horizonCull: true,
    clampTo: 'both',
    drawOrder: 1,
  });

  // ---- Panel.
  const panel = element(doc, 'section', {
    class: 'gev-history',
    'aria-label': t('Human history atlas'),
  });
  const header = element(doc, 'header', { class: 'gev-history-header' });
  const title = element(doc, 'strong', {}, t('HUMAN HISTORY'));
  const yearReadout = element(doc, 'output', {
    class: 'gev-history-year',
    'aria-live': 'polite',
  });
  const close = element(doc, 'button', {
    type: 'button',
    class: 'gev-history-close',
    'aria-label': t('Close'),
  });
  close.textContent = '×';
  header.append(title, yearReadout, close);

  const controls = element(doc, 'div', { class: 'gev-history-controls' });
  const play = element(doc, 'button', {
    type: 'button',
    class: 'gev-history-play',
    'aria-pressed': 'false',
    'aria-label': t('Play through time'),
  });
  play.textContent = '▶';
  const slider = element(doc, 'input', {
    type: 'range',
    min: '0',
    max: String(SLIDER_STEPS),
    step: '1',
    'aria-label': t('Year'),
  });
  controls.append(play, slider);

  const toggles = element(doc, 'div', { class: 'gev-history-toggles' });
  const toggleSpecs = [
    ['borders', t('Civilizations and borders'), '#9aa7b8'],
    ['people', ROUTE.people.label(), ROUTE.people.color],
    ['religion', ROUTE.religion.label(), ROUTE.religion.color],
    ['events', t('Battles, wars and plagues'), KIND.battle.color],
  ];
  for (const [key, text, color] of toggleSpecs) {
    const label = element(doc, 'label');
    const box = element(doc, 'input', { type: 'checkbox' });
    box.checked = layers[key];
    box.addEventListener('change', () => {
      layers[key] = box.checked;
      render();
    });
    const swatch = element(doc, 'span', { class: 'gev-history-swatch' });
    swatch.style.background = color;
    label.append(box, swatch, doc.createTextNode(text));
    toggles.append(label);
  }

  const status = element(doc, 'p', { class: 'gev-history-status' });
  const nearby = element(doc, 'ol', {
    class: 'gev-history-nearby',
    'aria-label': t('Events near this year'),
  });
  const card = element(doc, 'div', { class: 'gev-history-card', hidden: '' });
  const credits = element(doc, 'p', { class: 'gev-history-credits' });
  credits.append(
    link(
      doc,
      `https://github.com/${BASEMAP_REPO}`,
      t('Borders: historical-basemaps (GPL-3.0)'),
    ),
    doc.createTextNode(' · '),
    link(doc, 'https://www.wikidata.org/', t('Events: Wikidata (CC0)')),
    doc.createTextNode(' · '),
    doc.createTextNode(t('Routes are generalized.')),
  );
  panel.append(header, controls, toggles, status, nearby, card, credits);
  const tooltip = element(doc, 'div', {
    class: 'gev-history-tooltip',
    hidden: '',
  });
  doc.body.append(panel, tooltip);

  // ---- Borders: one snapshot drawn at a time; the last few kept parsed.
  const snapshots = new Map();
  let shownSnapshot = null;
  let bordersRequest = 0;

  function loadSnapshot(snapshotYear) {
    if (!snapshots.has(snapshotYear)) {
      const promise = fetch(snapshotUrl(snapshotYear))
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json();
        })
        .then((collection) => {
          const shapes = bordersFromGeoJson(collection, snapshotYear);
          const outlines = outlinesOf(shapes).map((outline) => ({
            id: outline.id,
            positions: outline.path.map(({ lon, lat }) =>
              fromDegrees(lon, lat),
            ),
            widthPx: 1.5,
            mode: 'draped',
            style: { kind: 'solid', color: outline.color },
            meta: outline.meta,
          }));
          return { shapes, outlines };
        });
      promise.catch(() => snapshots.delete(snapshotYear));
      snapshots.set(snapshotYear, promise);
      while (snapshots.size > 4)
        snapshots.delete(snapshots.keys().next().value);
    }
    return snapshots.get(snapshotYear);
  }

  async function showBorders(year) {
    const snapshotYear = snapshotFor(year);
    if (snapshotYear === shownSnapshot) return;
    shownSnapshot = snapshotYear;
    const request = ++bordersRequest;
    const when = formatYear(snapshotYear);
    status.textContent = t('Loading borders for {year}…', { year: when });
    try {
      const { shapes, outlines } = await loadSnapshot(snapshotYear);
      if (request !== bordersRequest || disposed) return;
      borders.set(shapes);
      outlineSet.set(outlines);
      status.textContent = t('Borders as of {year}', { year: when });
    } catch (error) {
      if (request !== bordersRequest || disposed) return;
      shownSnapshot = null;
      status.textContent = t('Borders for {year} could not load.', {
        year: when,
      });
      console.error('Human history borders failed:', error);
    }
  }

  const routeById = new Map(
    routesBundle.routes.map((route) => [route.id, route]),
  );
  const routePositions = new Map(
    routesBundle.routes.map((route) => [
      route.id,
      route.path.map(([lon, lat]) => fromDegrees(lon, lat, 0)),
    ]),
  );
  const eventById = new Map(
    eventsBundle.events.map((event) => [event.id, event]),
  );

  // ---- Rendering a year.
  let year = START_YEAR;

  function render() {
    // What sat under the cursor belonged to the previous year.
    tooltip.hidden = true;
    yearReadout.textContent = formatYear(year);
    borders.setOptions({ show: layers.borders });
    outlineSet.setOptions({ show: layers.borders });
    showBorders(year);

    routeSet.set(
      routesBundle.routes.map((route) => {
        const progress = routeProgress(route, year);
        return {
          id: route.id,
          positions: routePositions.get(route.id),
          widthPx: 9,
          mode: 'draped',
          style: { kind: 'arrow', color: rgba(ROUTE[route.kind].color, 0.85) },
          revealFraction: Math.max(progress ?? 0, 0.02),
          show: progress !== null && layers[route.kind],
          meta: { kind: 'route', id: route.id },
        };
      }),
    );

    const lit = layers.events ? eventsAt(eventsBundle.events, year) : [];
    eventSet.set(
      lit.map(({ event, strength }) => ({
        id: event.id,
        pos: { lon: event.lon, lat: event.lat },
        height: 'clampGround',
        disableDepthTest: Number.POSITIVE_INFINITY,
        pixelSize: event.kind === 'war' ? 14 : 9,
        color: rgba(
          (KIND[event.kind] ?? KIND.battle).color,
          0.35 + 0.65 * strength,
        ),
        outlineColor: [0, 0, 0, 0.7],
        outlineWidth: 1,
        meta: { kind: 'event', id: event.id },
      })),
    );

    const top = lit
      .map(({ event }) => event)
      .sort((a, b) => b.links - a.links)
      .slice(0, 6);
    nearby.replaceChildren(
      ...top.map((event) => {
        const item = element(doc, 'li');
        const button = element(doc, 'button', { type: 'button' });
        button.textContent = `${formatYear(event.year)} · ${event.name}`;
        button.addEventListener('click', () => focusEvent(event));
        item.append(button);
        return item;
      }),
    );
  }

  slider.addEventListener('input', () => {
    year = sliderToYear(Number(slider.value));
    render();
  });

  // ---- Playback.
  let frame = 0;
  function stop() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    play.textContent = '▶';
    play.setAttribute('aria-pressed', 'false');
  }
  function tick() {
    const next = Number(slider.value) + PLAY_STEP;
    if (next > SLIDER_STEPS) return stop();
    slider.value = String(next);
    year = sliderToYear(next);
    render();
    frame = requestAnimationFrame(tick);
  }
  play.addEventListener('click', () => {
    if (frame) return stop();
    if (Number(slider.value) >= SLIDER_STEPS) slider.value = '0';
    play.textContent = '❚❚';
    play.setAttribute('aria-pressed', 'true');
    frame = requestAnimationFrame(tick);
  });

  // ---- Details on click, a name on hover.
  function describe(meta) {
    if (meta?.kind === 'event') {
      const event = eventById.get(meta.id);
      if (!event) return null;
      const when = event.end
        ? `${formatYear(event.year)} – ${formatYear(event.end)}`
        : formatYear(event.year);
      const links = element(doc, 'span');
      if (event.wp) {
        const page = encodeURIComponent(event.wp.replaceAll(' ', '_'));
        links.append(
          link(doc, `https://en.wikipedia.org/wiki/${page}`, 'Wikipedia'),
          doc.createTextNode(' · '),
        );
      }
      links.append(
        link(doc, `https://www.wikidata.org/wiki/${event.id}`, 'Wikidata'),
      );
      const kind = (KIND[event.kind] ?? KIND.battle).label();
      const line = element(doc, 'span');
      line.textContent = `${kind} · ${when}`;
      const nodes = [element(doc, 'strong', {}, event.name), line];
      if (event.at) {
        const place = element(doc, 'span');
        place.textContent = event.at;
        nodes.push(place);
      }
      return { name: event.name, nodes: [...nodes, links] };
    }
    if (meta?.kind === 'route') {
      const route = routeById.get(meta.id);
      if (!route) return null;
      const line = element(doc, 'span');
      line.textContent = t('{kind} · {when} (approximate)', {
        kind: ROUTE[route.kind].label(),
        when: `${formatYear(route.start)} – ${formatYear(route.end)}`,
      });
      return {
        name: route.name,
        nodes: [
          element(doc, 'strong', {}, route.name),
          line,
          link(doc, route.source, t('Overview')),
        ],
      };
    }
    if (meta?.kind === 'polity') {
      const line = element(doc, 'span');
      line.textContent = [
        meta.polity !== meta.name
          ? t('Part of {polity}', { polity: meta.polity })
          : null,
        t('Borders as of {year}', { year: formatYear(meta.snapshotYear) }),
      ]
        .filter(Boolean)
        .join(' · ');
      return {
        name: meta.name,
        nodes: [element(doc, 'strong', {}, meta.name), line],
      };
    }
    return null;
  }

  const ours = (hit) => Boolean(hit) && Object.values(SET).includes(hit.set);

  function showCard(described) {
    if (!described) return;
    card.replaceChildren(...described.nodes);
    card.hidden = false;
  }

  function focusEvent(event) {
    showCard(describe({ kind: 'event', id: event.id }));
    cameraOf(viewer).flyTo(
      { lon: event.lon, lat: event.lat, height: 1.2e6 },
      { durationS: 1.5 },
    );
  }

  const offClick = input.onClick((event) => {
    if (ours(event.drawHit)) showCard(describe(event.drawHit.meta));
  });

  let hoverAt = null;
  const offMove = input.onPointer('move', ({ endPosition }) => {
    if (!endPosition) return;
    const scheduled = hoverAt !== null;
    hoverAt = endPosition;
    if (scheduled) return;
    requestAnimationFrame(() => {
      const at = hoverAt;
      hoverAt = null;
      if (disposed) return;
      const hit = queryOf(viewer).pick(at.x, at.y);
      const name = ours(hit) ? describe(hit.meta)?.name : null;
      tooltip.hidden = !name;
      if (!name) return;
      tooltip.textContent = name;
      const box = canvasOf(viewer).getBoundingClientRect();
      tooltip.style.left = `${box.left + at.x + 14}px`;
      tooltip.style.top = `${box.top + at.y + 14}px`;
    });
  });

  // ---- Lifetime.
  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    bordersRequest += 1;
    offClick();
    offMove();
    borders.dispose();
    outlineSet.dispose();
    routeSet.dispose();
    eventSet.dispose();
    snapshots.clear();
    panel.remove();
    tooltip.remove();
  }
  close.addEventListener('click', dispose);

  cameraOf(viewer).flyTo({ lon: 25, lat: 25, height: 2.2e7 }, { durationS: 2 });
  slider.value = String(Math.round(yearToSlider(year)));
  render();
  return dispose;
}
