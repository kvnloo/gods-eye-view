/**
 * World Campaign HUD: a strategy-game overlay for the GEV globe.
 * Self-contained, no dependencies, no HTML interpolation. Load hud.css beside it.
 * Keep the syntax old enough for TV browsers (no ?. or ??).
 */

const KINDS = [
  ['all', 'All'],
  ['project', 'Projects'],
  ['model', 'Models'],
  ['network', 'Networks'],
  ['field', 'Field'],
];
const KIND_NAME = {
  project: 'Project',
  model: 'Model',
  network: 'Network',
  field: 'Field',
};
const STATS = [
  ['merged', 'Merged'],
  ['released', 'Repos in tags'],
  ['projects', 'Projects'],
  ['regions', 'Modeled countries'],
];
const STORE = 'gev.campaign.v1';
const TOUR_MS = 20000;
const KEYS = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function add(parent) {
  for (let i = 1; i < arguments.length; i++) {
    if (arguments[i]) parent.appendChild(arguments[i]);
  }
  return parent;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function button(cls, text, onClick) {
  const node = el('button', cls, text);
  node.type = 'button';
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

/** http(s) only; `internal` additionally requires this page's origin. */
function safeUrl(value, internal) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, window.location.href);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (internal && url.origin !== window.location.origin) return null;
    return url;
  } catch (e) {
    return null;
  }
}

function count(value) {
  return typeof value === 'number' && isFinite(value)
    ? value.toLocaleString('en-US')
    : '—';
}

function asOfText(iso) {
  const date = new Date(iso);
  if (!iso || isNaN(date.getTime())) return 'Snapshot date unknown';
  const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
  const two = (n) => (n < 10 ? '0' : '') + n;
  return `As of ${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${two(date.getUTCHours())}:${two(date.getUTCMinutes())} UTC`;
}

function isGeographic(m) {
  return (
    typeof m.lat === 'number' &&
    isFinite(m.lat) &&
    typeof m.lon === 'number' &&
    isFinite(m.lon)
  );
}

function loadProgress() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORE)) || {};
    return {
      tracked: typeof saved.tracked === 'string' ? saved.tracked : null,
      scouted: Array.isArray(saved.scouted) ? saved.scouted : [],
    };
  } catch (e) {
    return { tracked: null, scouted: [] };
  }
}

export function mountCampaign({ data, tv, select, filter, cast }) {
  const missions = data && Array.isArray(data.missions) ? data.missions : [];
  const networks = data && Array.isArray(data.networks) ? data.networks : [];
  const stats = (data && data.stats) || {};
  const byId = new Map(missions.map((m) => [String(m.id), m]));
  const progress = loadProgress();
  const scouted = new Set(progress.scouted.map(String));
  let tracked = byId.has(progress.tracked) ? progress.tracked : null;
  // A tracked id missing from this snapshot is kept in storage, not erased.
  let storedTracked = progress.tracked;
  let current = null;
  let kind = 'all';
  let query = '';
  let touring = Boolean(tv);
  let tourTimer = 0;
  let initialTimer = 0;
  let alive = true;
  const rows = new Map();

  /* ---------- frame ---------- */
  const root = el('div', `wc-root${tv ? ' wc-tv' : ''}`);
  root.setAttribute('data-tab', 'missions');

  const top = el('header', 'wc-top');
  const brand = add(
    el('div', 'wc-brand'),
    el('h1', 'wc-title', 'World Campaign'),
    el('div', 'wc-asof', asOfText(data && data.asOf)),
  );
  const impact = el('dl', 'wc-stats');
  // i18n-ignore: local English campaign
  impact.setAttribute('aria-label', 'Recorded open source impact');
  STATS.forEach(([key, label]) => {
    add(
      impact,
      add(
        el('div', `wc-stat wc-stat-${key}`),
        el('dt', null, label),
        el('dd', null, count(stats[key])),
      ),
    );
  });
  const scoutCount = el('b', 'wc-scout-count');
  const scoutFill = el('i');
  const scout = add(
    el('div', 'wc-scout'),
    add(el('div', 'wc-scout-line'), el('span', null, 'Scouted'), scoutCount),
    add(el('div', 'wc-meter'), scoutFill),
    el('small', null, 'Your progress on this device, not impact'),
  );
  add(top, brand, impact, scout);
  if (!tv) {
    const tvButton = button('wc-btn wc-cast', 'Play on TV', () => {
      if (typeof cast === 'function') cast();
    });
    add(top, tvButton);
  }

  /* ---------- mission board ---------- */
  const board = el('section', 'wc-panel wc-board');
  // i18n-ignore: local English campaign
  board.setAttribute('aria-label', 'Missions');
  const boardHead = add(
    el('div', 'wc-head'),
    el('h2', null, 'Missions'),
    el('span', 'wc-found'),
  );
  const found = boardHead.lastChild;
  const search = el('input', 'wc-search');
  search.type = 'search';
  // i18n-ignore: local English campaign
  search.placeholder = 'Search title, repo or place';
  // i18n-ignore: local English campaign
  search.setAttribute('aria-label', 'Search missions');
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.addEventListener('input', () => {
    query = search.value.trim().toLowerCase();
    renderList();
  });
  const chips = el('div', 'wc-chips');
  const chipNodes = new Map();
  KINDS.forEach(([key, label]) => {
    const total =
      key === 'all'
        ? missions.length
        : missions.filter((m) => m.kind === key).length;
    const chip = button(`wc-chip wc-k-${key}`, label, () => setKind(key));
    add(chip, el('small', null, total));
    chipNodes.set(key, chip);
    add(chips, chip);
  });
  const list = el('ul', 'wc-list');
  add(board, boardHead, search, chips, list);

  /* ---------- briefing ---------- */
  const brief = el('section', 'wc-panel wc-brief');
  // i18n-ignore: local English campaign
  brief.setAttribute('aria-label', 'Mission briefing');

  /* ---------- dock ---------- */
  const dock = el('footer', 'wc-dock');
  const objective = button('wc-panel wc-objective', null, () => {
    if (tracked) userSelect(tracked, true);
  });
  const objectiveLabel = el('span', 'wc-eyebrow');
  const objectiveTitle = el('b');
  const objectiveNext = el('span', 'wc-objective-next');
  add(objective, objectiveLabel, objectiveTitle, objectiveNext);

  const controls = el('div', 'wc-controls');
  const tourState = el('span', 'wc-tour');
  const tourBar = el('i');
  add(
    controls,
    button('wc-btn', '‹ Previous', () => step(-1, true)),
    tv ? tourState : null,
    button('wc-btn', 'Next ›', () => step(1, true)),
  );

  const nets = el('section', 'wc-panel wc-nets');
  // i18n-ignore: local English campaign
  nets.setAttribute('aria-label', 'Network coverage');
  add(nets, el('h2', null, 'Network coverage'));
  const netList = el('ul');
  networks.forEach((n) => {
    const total = typeof n.total === 'number' ? n.total : NaN;
    const mapped = typeof n.mapped === 'number' ? n.mapped : NaN;
    const fill = el('i');
    if (total > 0 && mapped >= 0) {
      fill.style.width = `${Math.min(100, (mapped / total) * 100)}%`;
    }
    add(
      netList,
      add(
        el('li'),
        add(
          el('div', 'wc-net-line'),
          el('b', null, n.name),
          el('span', null, `${count(n.mapped)} / ${count(n.total)} mapped`),
        ),
        add(el('div', 'wc-meter'), fill),
        el('small', null, n.status),
      ),
    );
  });
  if (!networks.length) add(netList, el('li', null, 'No networks reported'));
  add(nets, netList);
  add(dock, nets, objective, controls);

  /* ---------- phone tabs ---------- */
  const tabs = el('nav', 'wc-tabs');
  const tabNodes = new Map();
  [
    ['missions', 'Missions'],
    ['brief', 'Briefing'],
    ['nets', 'Networks'],
    ['globe', 'Globe'],
  ].forEach(([key, label]) => {
    const tab = button('wc-tab', label, () => setTab(key));
    tabNodes.set(key, tab);
    add(tabs, tab);
  });

  add(root, top, board, brief, dock, tabs);
  document.body.appendChild(root);

  /* ---------- state ---------- */
  function save() {
    try {
      window.localStorage.setItem(
        STORE,
        JSON.stringify({
          tracked: storedTracked,
          scouted: Array.from(scouted),
        }),
      );
    } catch (e) {
      /* private mode or full storage: progress lasts for this visit */
    }
  }

  function setTab(key) {
    root.setAttribute('data-tab', key);
    tabNodes.forEach((node, name) => {
      node.setAttribute('aria-pressed', String(name === key));
    });
  }

  function matches(m) {
    if (kind !== 'all' && m.kind !== kind) return false;
    if (!query) return true;
    return [m.title, m.repo, m.place, m.stage, m.summary]
      .join(' ')
      .toLowerCase()
      .includes(query);
  }

  function visible() {
    return missions.filter(matches);
  }

  function missionRow(m, pinned) {
    const id = String(m.id);
    const row = button(`wc-row wc-k-${m.kind}`, null, () =>
      userSelect(id, true),
    );
    const flags = el('span', 'wc-flags');
    add(
      row,
      el('span', 'wc-mark'),
      add(
        el('span', 'wc-row-text'),
        pinned ? el('span', 'wc-pinned', 'Current, outside this filter') : null,
        el('b', null, m.title),
        el(
          'span',
          'wc-row-meta',
          [KIND_NAME[m.kind], m.place].filter(Boolean).join(' · '),
        ),
      ),
      flags,
    );
    rows.set(id, row);
    decorate(id);
    return add(el('li'), row);
  }

  function decorate(id) {
    const row = rows.get(id);
    if (!row) return;
    const flags = row.lastChild;
    clear(flags);
    if (id === tracked) add(flags, el('em', 'wc-flag-tracked', 'Tracked'));
    else if (scouted.has(id)) add(flags, el('em', null, 'Scouted'));
    if (id === current) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
  }

  function renderList() {
    const items = visible();
    const hadFocus = list.contains(document.activeElement);
    clear(list);
    rows.clear();
    const shown = byId.get(current);
    if (shown && !matches(shown)) add(list, missionRow(shown, true));
    items.forEach((m) => add(list, missionRow(m, false)));
    if (!items.length) {
      add(
        list,
        el(
          'li',
          'wc-empty',
          missions.length
            ? 'No missions match. Clear the search or choose All.'
            : 'No missions in this snapshot.',
        ),
      );
    }
    found.textContent = `${items.length} of ${missions.length}`;
    if (hadFocus) focusCurrent();
  }

  function renderBrief() {
    const hadFocus = brief.contains(document.activeElement);
    clear(brief);
    const m = byId.get(current);
    if (!m) {
      add(brief, el('p', 'wc-empty', 'Select a mission to open its briefing.'));
      return;
    }
    brief.className = `wc-panel wc-brief wc-k-${m.kind}`;
    const scroll = el('div', 'wc-brief-scroll');
    const where = [m.place];
    if (isGeographic(m)) {
      where.push(
        `${Math.abs(m.lat).toFixed(1)}°${m.lat < 0 ? 'S' : 'N'} ${Math.abs(m.lon).toFixed(1)}°${m.lon < 0 ? 'W' : 'E'}`,
      );
    } else {
      where.push('Not placed on the map');
    }
    add(
      scroll,
      add(
        el('div', 'wc-tags'),
        add(
          el('span', 'wc-kind'),
          el('span', 'wc-mark'),
          el('span', null, KIND_NAME[m.kind] || 'Mission'),
        ),
        m.stage ? el('span', 'wc-stage', m.stage) : null,
      ),
      el('h2', 'wc-brief-title', m.title),
      el('div', 'wc-repo', m.repo),
      el('div', 'wc-where', where.filter(Boolean).join(' · ')),
      el('p', 'wc-summary', m.summary),
      add(
        el('div', 'wc-next'),
        el('span', 'wc-eyebrow', 'Next research objective'),
        el('p', null, m.next || 'None recorded'),
      ),
    );

    const sources = Array.isArray(m.sources) ? m.sources : [];
    const evidence = el('ul', 'wc-sources');
    sources.forEach((source) => {
      const url = safeUrl(source && source.url, false);
      const label = (source && source.label) || (url ? url.hostname : 'Source');
      const item = el(url && !tv ? 'a' : 'div', 'wc-source');
      if (url && !tv) {
        item.href = url.href;
        item.target = '_blank';
        item.rel = 'noopener noreferrer';
      }
      add(
        item,
        el('b', null, label),
        el('span', null, url ? url.hostname : 'Link unavailable'),
      );
      add(evidence, add(el('li'), item));
    });
    add(
      scroll,
      el('h3', 'wc-eyebrow', `Evidence (${sources.length})`),
      sources.length
        ? evidence
        : el('p', 'wc-empty', 'No source links recorded.'),
    );

    const actions = el('div', 'wc-actions');
    const isTracked = tracked === current;
    const track = button(
      'wc-btn wc-primary wc-track',
      isTracked ? 'Stop tracking' : 'Track objective',
      toggleTrack,
    );
    track.setAttribute('aria-pressed', String(isTracked));
    add(actions, track);
    const internal = tv ? null : safeUrl(m.link, true);
    if (internal) {
      const open = el('a', 'wc-btn', 'Open mission');
      open.href = internal.href;
      add(actions, open);
    }
    add(brief, scroll, actions);
    if (hadFocus) track.focus();
  }

  function renderProgress() {
    let done = 0;
    byId.forEach((m, id) => {
      if (scouted.has(id)) done++;
    });
    scoutCount.textContent = `${done} of ${byId.size}`;
    scoutFill.style.width = `${byId.size ? (done / byId.size) * 100 : 0}%`;
    const m = byId.get(tracked);
    objective.disabled = !m;
    // i18n-ignore: local English campaign
    objectiveLabel.textContent = m
      ? 'Tracked objective'
      : 'No tracked objective';
    // i18n-ignore: local English campaign
    objectiveTitle.textContent = m ? m.title : 'Pick a mission to pursue';
    // i18n-ignore: local English campaign
    objectiveNext.textContent = m
      ? m.next || 'No next step recorded'
      : 'Open a briefing and choose Track objective.';
  }

  function toggleTrack() {
    if (!byId.has(current)) return;
    const previous = tracked;
    tracked = tracked === current ? null : current;
    storedTracked = tracked;
    save();
    if (previous) decorate(previous);
    decorate(current);
    renderProgress();
    renderBrief();
    const track = brief.querySelector('.wc-track');
    if (track) track.focus();
  }

  function markScouted(id) {
    if (scouted.has(id)) return;
    scouted.add(id);
    save();
    renderProgress();
  }

  /** Moves the HUD to a mission. Never calls back into the controller. */
  function apply(id) {
    if (id === current || !byId.has(id)) return false;
    const previous = current;
    current = id;
    const pinnedChange =
      (byId.has(previous) && !matches(byId.get(previous))) ||
      !matches(byId.get(id));
    if (pinnedChange) renderList();
    else {
      decorate(previous);
      decorate(id);
    }
    renderBrief();
    reveal(rows.get(id));
    return true;
  }

  function reveal(row) {
    if (!row) return;
    const box = list.getBoundingClientRect();
    const item = row.getBoundingClientRect();
    if (item.top < box.top) list.scrollTop -= box.top - item.top;
    else if (item.bottom > box.bottom)
      list.scrollTop += item.bottom - box.bottom;
  }

  function notify(id) {
    if (typeof select === 'function') select(id);
  }

  function userSelect(id, openBrief) {
    stopTour();
    if (!byId.has(id)) return;
    apply(id);
    markScouted(id);
    decorate(id);
    if (openBrief) setTab('brief');
    // Also sent for the current mission so the map can fly back to it.
    notify(id);
  }

  function step(direction) {
    const items = visible();
    if (!items.length) return;
    const at = items.findIndex((m) => String(m.id) === current);
    const next =
      at < 0
        ? direction > 0
          ? 0
          : items.length - 1
        : (at + direction + items.length) % items.length;
    userSelect(String(items[next].id), false);
  }

  function setKind(next) {
    stopTour();
    kind = next;
    chipNodes.forEach((chip, key) => {
      chip.setAttribute('aria-pressed', String(key === kind));
    });
    if (typeof filter === 'function') filter(kind);
    const items = visible();
    const keeps = items.some((m) => String(m.id) === current);
    if (!keeps && items.length) {
      apply(String(items[0].id));
      notify(current);
    }
    renderList();
    list.scrollTop = 0;
    reveal(rows.get(current));
  }

  /* ---------- TV tour ---------- */
  function restartBar() {
    tourBar.className = '';
    void tourBar.offsetWidth;
    tourBar.className = 'wc-run';
  }

  function tourStep() {
    if (!alive || !touring) return;
    const stops = visible().filter(isGeographic);
    if (stops.length) {
      const at = stops.findIndex((m) => String(m.id) === current);
      const id = String(stops[(at + 1) % stops.length].id);
      if (apply(id)) notify(id);
      // Keep the remote's focus ring on the mission being shown.
      if (list.contains(document.activeElement)) focusCurrent();
      restartBar();
    }
    tourTimer = window.setTimeout(tourStep, TOUR_MS);
  }

  function renderTour() {
    clear(tourState);
    add(
      tourState,
      el('span', null, touring ? 'Auto tour' : 'You have control'),
      touring ? add(el('span', 'wc-meter'), tourBar) : null,
    );
  }

  function stopTour() {
    if (!touring) return;
    touring = false;
    window.clearTimeout(tourTimer);
    renderTour();
  }

  /* ---------- focus and remote ---------- */
  function focusCurrent() {
    const row = rows.get(current) || list.querySelector('button');
    if (row) {
      row.focus({ preventScroll: true });
      reveal(row);
    }
  }

  function focusables() {
    return Array.from(
      root.querySelectorAll('button:not([disabled]), a[href], input'),
    ).filter((node) => node.getClientRects().length > 0);
  }

  function moveFocus(direction) {
    const active = document.activeElement;
    if (!root.contains(active)) {
      focusCurrent();
      return;
    }
    // Inside the list, up and down follow list order, including off screen rows.
    if (list.contains(active) && (direction === 'up' || direction === 'down')) {
      const all = Array.from(list.querySelectorAll('button'));
      const next = all[all.indexOf(active) + (direction === 'down' ? 1 : -1)];
      if (next) {
        next.focus({ preventScroll: true });
        reveal(next);
        return;
      }
      if (direction === 'down') return;
    }
    // Right from the list goes straight to the briefing's main action.
    if (list.contains(active) && direction === 'right') {
      const track = brief.querySelector('.wc-track');
      if (track && track.getClientRects().length) track.focus();
      return;
    }
    const from = active.getBoundingClientRect();
    const horizontal = direction === 'left' || direction === 'right';
    const sign = direction === 'right' || direction === 'down' ? 1 : -1;
    let best = null;
    let bestScore = Infinity;
    focusables().forEach((node) => {
      if (node === active) return;
      if (list.contains(active) && list.contains(node)) return;
      const to = node.getBoundingClientRect();
      const dx = (to.left + to.right - from.left - from.right) / 2;
      const dy = (to.top + to.bottom - from.top - from.bottom) / 2;
      const along = (horizontal ? dx : dy) * sign;
      if (along <= 2) return;
      const gap = horizontal
        ? Math.max(0, to.top - from.bottom, from.top - to.bottom)
        : Math.max(0, to.left - from.right, from.left - to.right);
      const score = along + gap * 3 + Math.abs(horizontal ? dy : dx) * 0.2;
      if (score < bestScore) {
        best = node;
        bestScore = score;
      }
    });
    if (!best) return;
    // Entering the list lands on the current mission.
    if (list.contains(best) && !list.contains(active)) focusCurrent();
    else best.focus();
  }

  function onKey(event) {
    stopTour();
    const active = document.activeElement;
    const inside = root.contains(active);
    if (!inside && !tv) return;
    // Another dialog (cast/pair) keeps its own keys.
    if (!inside && active && active.closest('dialog, [role="dialog"]')) return;
    const direction = KEYS[event.keyCode];
    if (direction) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (
        active === search &&
        (direction === 'left' || direction === 'right')
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      moveFocus(direction);
    } else if (event.keyCode === 13 && !inside) {
      event.preventDefault();
      event.stopPropagation();
      focusCurrent();
    }
  }

  /** Keeps typing and button presses away from the globe's shortcuts. */
  function contain(event) {
    event.stopPropagation();
  }

  const inputs = ['pointerdown', 'mousedown', 'touchstart', 'wheel'];
  window.addEventListener('keydown', onKey, true);
  inputs.forEach((name) =>
    window.addEventListener(name, stopTour, { capture: true, passive: true }),
  );
  root.addEventListener('keydown', contain);
  root.addEventListener('keyup', contain);

  /* ---------- start ---------- */
  setTab('missions');
  chipNodes.forEach((chip, key) => {
    chip.setAttribute('aria-pressed', String(key === kind));
  });
  current = missions.length ? String(missions[0].id) : null;
  renderList();
  renderBrief();
  renderProgress();
  renderTour();
  // Deferred so the controller holds the returned handle before select() runs.
  initialTimer = window.setTimeout(() => {
    if (!alive || !current) return;
    notify(current);
    if (tv) {
      focusCurrent();
      if (touring) {
        restartBar();
        tourTimer = window.setTimeout(tourStep, TOUR_MS);
      }
    }
  }, 0);

  return {
    tracked: () => tracked,
    setTracked(id) {
      const previous = tracked;
      tracked = byId.has(id) ? id : null;
      if (previous) decorate(previous);
      if (tracked) decorate(tracked);
      renderProgress();
      renderBrief();
    },
    /** Sync to a change made outside the HUD (map pick, cast remote). */
    show(id) {
      if (!alive) return;
      if (!apply(String(id))) return;
      stopTour();
      markScouted(current);
      decorate(current);
    },
    destroy() {
      if (!alive) return;
      alive = false;
      window.clearTimeout(tourTimer);
      window.clearTimeout(initialTimer);
      window.removeEventListener('keydown', onKey, true);
      inputs.forEach((name) =>
        window.removeEventListener(name, stopTour, { capture: true }),
      );
      root.remove();
    },
  };
}
