/* Roon Web — frontend
 * State machine for the Roon browse API + WebSocket-driven player UI.
 *
 * Browse model recap (mirrors what the desktop client does):
 *   1. Start a session with { hierarchy, pop_all: true } to reset.
 *   2. browse_browse() returns an "action": 'list' | 'action_list' | 'message' | 'none'
 *      and a "list" descriptor (title, count, level...).
 *   3. browse_load() pages through the items of the current list.
 *   4. Selecting an item: browse_browse({ item_key, zone_or_output_id }).
 *      If it returns action_list, we show a menu (Play Now / Add to Queue / etc.).
 *      If it returns list, we drill down a level.
 */

(() => {
  'use strict';

  // ============== state ==============
  const state = {
    core: 'none',               // 'connected' | 'lost' (server is reconnecting) | 'none'
    zones: [],
    outputs: [],
    selectedZoneId: null,
    queue: [],
    seekPosition: null,         // tracked between websocket events
    seekUpdatedAt: 0,
    seekDragging: false,
    volumeDragging: false,
    breadcrumbs: [],            // [{title, key, scroll, loaded}], one per Roon level
    currentList: null,
    currentItems: [],
    currentHierarchy: 'browse',
    currentSessionKey: 'default',
    currentInput: undefined,    // search term
    shown: false,               // a list is on screen, not a spinner or an error
    tileMode: false,            // current list is shown as an artwork grid
  };

  let ws = null;
  let wsReconnectTimer = null;
  let seekTickTimer = null;
  let navToken = 0;             // bumped per navigation so late responses are dropped
  let loadingTimer = null;
  let loadMoreObserver = null;
  let zonesSignature = null;
  let sheetReturnFocus = null;

  const PAGE_SIZE = 200;

  // ============== utils ==============
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const el = (tag, attrs = {}, ...children) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v;
      else if (k === 'dataset') Object.assign(e.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined) e.setAttribute(k, v);
    }
    for (const c of children) {
      if (c == null) continue;
      e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return e;
  };
  const fmtTime = (s) => {
    if (s == null || isNaN(s)) return '0:00';
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h ? `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`
             : `${m}:${String(sec).padStart(2,'0')}`;
  };
  const icon = (path, size = 16) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [k, v] of Object.entries({
      viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
      stroke: 'currentColor', 'stroke-width': 2, 'aria-hidden': 'true',
    })) svg.setAttribute(k, v);
    svg.innerHTML = path;
    return svg;
  };
  // Artwork that falls back to `fallback` when Roon can't serve the image.
  const artwork = (key, size, fallback, attrs = {}) => {
    if (!key) return fallback();
    const img = el('img', { src: imgUrl(key, size, size), alt: '', ...attrs });
    img.addEventListener('error', () => img.replaceWith(fallback()), { once: true });
    return img;
  };
  const initial = (title) => (title || '?').slice(0, 1);
  const imgUrl = (key, w = 200, h = 200) => key ? `/api/image/${encodeURIComponent(key)}?width=${w}&height=${h}` : null;

  async function api(path, body = null, method = body ? 'POST' : 'GET') {
    const opts = { method, headers: {} };
    if (body) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(path, opts);
    if (!r.ok) {
      let msg = r.status >= 500 ? 'Roon didn’t respond. Check that the Core is running.' : r.statusText;
      try { msg = (await r.json()).detail || msg; } catch {}
      throw new Error(msg);
    }
    return r.headers.get('content-type')?.includes('json') ? r.json() : null;
  }

  // Fire a control request and tell the user if it didn't work.
  async function act(path, body, failure) {
    try {
      await api(path, body);
      return true;
    } catch {
      toast(failure, true);
      return false;
    }
  }

  let toastTimer = null;
  function toast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.toggle('error', isError);
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), isError ? 5000 : 2200);
  }

  // ============== websocket ==============
  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);

    ws.addEventListener('open', () => {
      clearTimeout(wsReconnectTimer);
      renderBanner();
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleWSMessage(msg);
    });
    ws.addEventListener('close', () => {
      ws = null;
      renderBanner();
      wsReconnectTimer = setTimeout(connectWS, 1500);
    });
    ws.addEventListener('error', () => { try { ws.close(); } catch {} });
  }

  function renderBanner() {
    const text = ws?.readyState !== WebSocket.OPEN ? 'Connection lost. Reconnecting…'
      : state.core === 'lost' ? 'Roon Core disconnected. Reconnecting…'
      : '';
    $('#offline-banner').textContent = text;
    $('#offline-banner').classList.toggle('hidden', !text);
  }

  function handleWSMessage(msg) {
    switch (msg.type) {
      case 'init':
        state.zones = msg.zones || [];
        state.outputs = msg.outputs || [];
        setCore(msg.core);
        break;
      case 'connection':
        setCore(msg.core);
        break;
      case 'state':
        state.zones = msg.zones || state.zones;
        state.outputs = msg.outputs || state.outputs;
        {
          const before = state.selectedZoneId;
          ensureSelectedZone();
          renderZones();
          renderPlayer();
          if (state.selectedZoneId !== before) fetchQueue();
        }
        break;
      case 'queue':
        if (msg.zone_id === state.selectedZoneId) {
          state.queue = msg.items || [];
          renderQueue();
        }
        break;
    }
  }

  const ZONE_PREF = 'roon-web.zone-output';
  function ensureSelectedZone() {
    if (state.selectedZoneId && state.zones.find(z => z.zone_id === state.selectedZoneId)) return;
    // Then the one chosen last time, then one that is playing. Grouping changes
    // zone ids, so the zone is remembered by its first output.
    let saved = null;
    try { saved = localStorage.getItem(ZONE_PREF); } catch {}
    const last = saved && state.zones.find(z => (z.outputs || []).some(o => o.output_id === saved));
    const playing = state.zones.find(z => z.state === 'playing');
    state.selectedZoneId = (last || playing || state.zones[0])?.zone_id || null;
  }

  function selectZone(zoneId) {
    state.selectedZoneId = zoneId;
    const output = selectedZone()?.outputs?.[0]?.output_id;
    try { if (output) localStorage.setItem(ZONE_PREF, output); } catch {}
    state.queue = [];
    renderZones();
    renderPlayer();
    renderQueue();
    fetchQueue();
  }

  function setCore(core) {
    state.core = core;
    renderBanner();
    ensureSelectedZone();
    renderZones();
    renderPlayer();
    if (core === 'none') { showSetupModal(); return; }
    hideSetupModal();
    if (core !== 'connected') return;
    fetchQueue();
    // If we never loaded the browse view, do it now.
    if (!state.currentList) openFirstPage();
  }

  // ============== setup modal ==============
  function showSetupModal() {
    if (!$('#setup-modal').classList.contains('hidden')) return;
    $('#setup-modal').classList.remove('hidden');
    $('#app').inert = true;
    $('#discover-btn').focus();
  }
  function hideSetupModal() {
    $('#setup-modal').classList.add('hidden');
    $('#app').inert = false;
  }

  async function discoverCores() {
    const status = $('#discover-status');
    const out = $('#discover-results');
    status.textContent = 'Searching the local network…';
    out.innerHTML = '';
    $('#discover-btn').disabled = true;
    try {
      const r = await api('/api/discover');
      if (!r.servers.length) {
        status.textContent = 'No Roon Cores found. Enter the address below.';
        return;
      }
      status.textContent = r.servers.length === 1 ? 'Found 1 Core.' : `Found ${r.servers.length} Cores.`;
      r.servers.forEach(s => {
        const row = el('div', { class: 'core' },
          el('span', {}, `${s.host}:${s.port}`),
          el('button', { onclick: () => connectTo(s.host, s.port) }, 'Connect')
        );
        out.appendChild(row);
      });
    } catch (e) {
      status.textContent = 'Discovery failed: ' + e.message;
    } finally {
      $('#discover-btn').disabled = false;
    }
  }

  async function connectTo(host, port) {
    const err = $('#setup-error');
    const progress = $('#setup-progress');
    const buttons = $$('#setup-modal button');
    err.textContent = '';
    progress.textContent = `Connecting to ${host}:${port}. The first time, click Enable in Roon → Settings → Extensions. You have a minute to do that.`;
    buttons.forEach(b => { b.disabled = true; });
    try {
      await api('/api/connect', { host, port: Number(port) });
      // The server pushes the new connection and zones over the WebSocket.
    } catch (e) {
      err.textContent = e.message;
    } finally {
      progress.textContent = '';
      buttons.forEach(b => { b.disabled = false; });
    }
  }

  // ============== zones / outputs / player ==============
  function selectedZone() { return state.zones.find(z => z.zone_id === state.selectedZoneId); }

  function renderZones() {
    // Player zone-picker label
    $('#zone-picker-name').textContent = selectedZone()?.display_name || 'No zone';

    // Roon pushes state every second while playing. Only rebuild the rail when
    // something visible changed, so hover and keyboard focus survive.
    const rows = state.zones.map(z => ({
      id: z.zone_id,
      name: z.display_name || 'Zone',
      state: z.state || 'stopped',
      line: zoneLine(z),
      active: z.zone_id === state.selectedZoneId,
    }));
    const signature = JSON.stringify(rows);
    if (signature === zonesSignature) return;
    zonesSignature = signature;

    const list = $('#zone-rail-list');
    const focusedZone = list.contains(document.activeElement) ? document.activeElement.dataset.zone : null;
    list.innerHTML = '';
    if (!rows.length) list.appendChild(el('div', { class: 'zone-empty' }, 'No zones available'));
    rows.forEach(z => {
      const card = el('button', {
        type: 'button',
        class: `zone-card ${z.state} ${z.active ? 'active' : ''}`,
        'aria-pressed': String(z.active),
        dataset: { zone: z.id },
        onclick: () => selectZone(z.id),
      },
        el('span', { class: 'zc-name' }, z.name),
        el('span', { class: 'zc-state' },
          el('span', { class: 'dot' }),
          el('span', { class: 'zc-line' }, z.line)
        )
      );
      list.appendChild(card);
      if (z.id === focusedZone) card.focus({ preventScroll: true });
    });
  }

  function zoneLine(z) {
    const s = z.state || 'stopped';
    return z.now_playing?.three_line?.line1 || s[0].toUpperCase() + s.slice(1);
  }

  // The cover in the player can be enlarged. Short windows have no room for
  // that, so there it stays small, and the choice comes back with the space.
  const COVER_PREF = 'roon-web.large-cover';
  const shortWindow = window.matchMedia('(max-height: 599px)');
  let largeCover = false;
  try { largeCover = localStorage.getItem(COVER_PREF) === '1'; } catch {}

  const coverIsLarge = () => largeCover && !shortWindow.matches;
  const coverSize = () => coverIsLarge() ? 640 : 128;

  function applyCoverSize() {
    const large = coverIsLarge();
    const label = large ? 'Shrink album art' : 'Enlarge album art';
    const btn = $('#player-cover');
    document.documentElement.classList.toggle('large-cover', large);
    btn.disabled = shortWindow.matches;
    btn.title = label;
    btn.setAttribute('aria-label', label);

    // Keep showing the small picture until the sharper one has arrived.
    const cover = $('#cover-art');
    const key = cover.dataset.key;
    if (!large || !key) return;
    const sharp = el('img', { alt: '' });
    sharp.addEventListener('load', () => {
      if (cover.dataset.key === key) cover.replaceChildren(sharp);
    }, { once: true });
    sharp.src = imgUrl(key, coverSize(), coverSize());
  }

  function toggleCoverSize() {
    largeCover = !largeCover;
    try { localStorage.setItem(COVER_PREF, largeCover ? '1' : '0'); } catch {}
    applyCoverSize();
  }

  function renderPlayer() {
    const z = selectedZone();
    const np = z?.now_playing;
    const cover = $('#cover-art');
    const imgKey = np?.image_key || '';
    if (cover.dataset.key !== imgKey) {
      cover.dataset.key = imgKey;
      cover.replaceChildren(artwork(imgKey, coverSize(), () => el('span', { class: 'cover-fallback' }, '♪')));
    }

    $('#np-title').textContent = np?.three_line?.line1 || np?.one_line?.line1 || 'Nothing playing';
    $('#np-artist').textContent = np?.three_line?.line2 || '';
    $('#np-album').textContent = np?.three_line?.line3 || '';
    $('#np-album-sep').style.display = (np?.three_line?.line2 && np?.three_line?.line3) ? '' : 'none';

    $('#np-title').title = np ? $('#np-title').textContent : '';
    $('.np-sub').title = [np?.three_line?.line2, np?.three_line?.line3].filter(Boolean).join(' · ');

    // Play / pause icon swap
    const playing = z?.state === 'playing';
    document.title = playing && np ? `${$('#np-title').textContent} · Roon` : 'Roon Web';
    $('#play-btn').title = playing ? 'Pause' : 'Play';
    $('#play-btn').setAttribute('aria-label', playing ? 'Pause' : 'Play');
    $('#play-icon').innerHTML = playing
      ? '<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>'
      : '<path d="M8 5v14l11-7z"/>';

    // Disabled states
    $('#prev-btn').disabled = !z?.is_previous_allowed;
    $('#next-btn').disabled = !z?.is_next_allowed;
    $('#play-btn').disabled = !(z?.is_play_allowed || z?.is_pause_allowed);
    $('#seek-bar').disabled = !z?.is_seek_allowed;

    $('#shuffle-btn').disabled = !z;
    $('#repeat-btn').disabled = !z;

    // Shuffle / repeat indicators
    const shuffle = !!z?.settings?.shuffle;
    $('#shuffle-btn').classList.toggle('active', shuffle);
    $('#shuffle-btn').setAttribute('aria-pressed', String(shuffle));
    const loop = z?.settings?.loop;
    const repeatBtn = $('#repeat-btn');
    repeatBtn.classList.toggle('active', !!loop && loop !== 'disabled');
    repeatBtn.classList.toggle('one', loop === 'loop_one');
    const repeatLabel = loop === 'loop_one' ? 'Repeat: one' : loop === 'loop' ? 'Repeat: all' : 'Repeat: off';
    repeatBtn.title = repeatLabel;
    repeatBtn.setAttribute('aria-label', repeatLabel);

    // Seek/scrubber
    const length = np?.length || 0;
    const seek = z?.seek_position ?? np?.seek_position ?? 0;
    state.seekPosition = seek;
    state.seekUpdatedAt = performance.now();
    if (!state.seekDragging) {
      const bar = $('#seek-bar');
      bar.max = length || 100;
      bar.value = seek || 0;
      bar.style.setProperty('--val', length ? `${(seek / length) * 100}%` : '0%');
      setSeekText(seek, length);
    }
    $('#time-total').textContent = fmtTime(length);

    // Volume from primary output. The bar is always 0–100, which is what the
    // server expects; Roon outputs may use dB or their own range.
    const out = z?.outputs?.[0];
    const vol = out?.volume;
    const hasLevel = !!vol && vol.max > vol.min;
    $('#volume').classList.toggle('hidden', !vol);
    const volBar = $('#volume-bar');
    volBar.classList.toggle('hidden', !hasLevel);
    if (vol) {
      const muted = !!vol.is_muted;
      const muteBtn = $('#mute-btn');
      muteBtn.classList.toggle('muted', muted);
      muteBtn.title = muted ? 'Unmute' : 'Mute';
      muteBtn.setAttribute('aria-label', `${muted ? 'Unmute' : 'Mute'} ${out.display_name || 'output'}`);
      $('#volume').classList.toggle('is-muted', muted);
    }
    if (hasLevel && !state.volumeDragging) {
      const pct = Math.round((((vol.value ?? vol.min) - vol.min) / (vol.max - vol.min)) * 100);
      volBar.value = pct;
      volBar.style.setProperty('--val', `${pct}%`);
      volBar.title = `${out.display_name || 'Volume'}: ${pct}%`;
      volBar.setAttribute('aria-label', `${out.display_name || 'Output'} volume`);
    }

    // Tick the local seek if playing
    clearInterval(seekTickTimer);
    if (playing && length) {
      seekTickTimer = setInterval(() => {
        const elapsed = (performance.now() - state.seekUpdatedAt) / 1000;
        const cur = Math.min(length, (state.seekPosition || 0) + elapsed);
        if (!state.seekDragging) {
          const bar = $('#seek-bar');
          bar.value = cur;
          bar.style.setProperty('--val', `${(cur / length) * 100}%`);
          setSeekText(cur, length);
        }
      }, 500);
    }
  }

  function setSeekText(seconds, length) {
    $('#time-now').textContent = fmtTime(seconds);
    $('#seek-bar').setAttribute('aria-valuetext', `${fmtTime(seconds)} of ${fmtTime(length)}`);
  }

  // ============== zone picker menu ==============
  function setZonePicker(open) {
    const menu = $('#zone-picker-menu');
    if (open) buildZonePickerMenu();
    menu.classList.toggle('hidden', !open);
    $('#zone-picker-btn').setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector('button')?.focus();
  }
  function zonePickerOpen() { return !$('#zone-picker-menu').classList.contains('hidden'); }
  function buildZonePickerMenu() {
    const menu = $('#zone-picker-menu');
    const done = () => { setZonePicker(false); $('#zone-picker-btn').focus(); };
    menu.innerHTML = '';
    if (!state.zones.length) {
      menu.appendChild(el('div', { class: 'zp-section' }, 'No zones available'));
      return;
    }
    menu.appendChild(el('div', { class: 'zp-section' }, 'Switch zone'));
    state.zones.forEach(z => {
      const active = z.zone_id === state.selectedZoneId;
      menu.appendChild(el('button', {
        type: 'button',
        class: `zp-item ${active ? 'active' : ''}`,
        'aria-pressed': String(active),
        onclick: () => { selectZone(z.zone_id); done(); }
      },
        el('span', { class: 'zp-name' }, z.display_name || 'Zone'),
        el('span', { class: 'zp-state' }, zoneLine(z))
      ));
    });
    if (state.zones.length > 1 && selectedZone()?.now_playing) {
      menu.appendChild(el('div', { class: 'zp-section' }, 'Move playback to'));
      state.zones.filter(z => z.zone_id !== state.selectedZoneId).forEach(z => {
        menu.appendChild(el('button', {
          type: 'button',
          class: 'zp-item',
          onclick: async () => {
            const from = state.selectedZoneId;
            done();
            if (await act(`/api/zones/${from}/transfer`, { to_zone_id: z.zone_id }, `Couldn’t move playback to ${z.display_name}.`)) {
              selectZone(z.zone_id);
            }
          }
        }, el('span', { class: 'zp-name' }, z.display_name || 'Zone')));
      });
    }
    // The sidebar's group button isn't shown on small screens.
    menu.appendChild(el('button', {
      type: 'button',
      class: 'zp-item zp-group',
      onclick: () => { done(); openGroupSheet(); }
    }, el('span', { class: 'zp-name' }, 'Group outputs…')));
  }

  // ============== browse / navigation ==============
  // Each page is one browser history entry, and going into an item always adds
  // exactly one. So going back a level is the same as going back in the browser.
  // An entry holds what's needed to reopen the page in Roon's browse session.
  function historyEntry() {
    return {
      roon: true,
      hierarchy: state.currentHierarchy,
      sessionKey: state.currentSessionKey,
      input: state.currentInput,
      crumbs: state.breadcrumbs,
    };
  }
  function pageUrl() {
    if (state.currentHierarchy === 'browse') return location.pathname;
    const term = state.currentInput ? `/${encodeURIComponent(state.currentInput)}` : '';
    return `#${state.currentHierarchy}${term}`;
  }
  function saveEntry(add = false) {
    history[add ? 'pushState' : 'replaceState'](historyEntry(), '', pageUrl());
  }
  // Note where we are in the list before leaving it.
  function rememberPosition() {
    const here = state.breadcrumbs[state.breadcrumbs.length - 1];
    if (!state.shown || !here) return;
    here.scroll = $('#content').scrollTop;
    here.loaded = state.currentItems.length;
    saveEntry();
  }

  function openFromUrl() {
    const [name, ...rest] = location.hash.slice(1).split('/');
    const known = $$('.nav-item').some(b => b.dataset.hierarchy === name);
    let term;
    try { term = decodeURIComponent(rest.join('/')); } catch {}
    if (!known || (name === 'search' && !term)) navigateRoot('browse', undefined, { replace: true });
    else navigateRoot(name, name === 'search' ? term : undefined, { replace: true });
  }

  function openFirstPage() {
    if (history.state?.roon) restore(history.state);
    else openFromUrl();
  }

  async function navigateRoot(hierarchy, input, { replace = false } = {}) {
    const token = ++navToken;
    clearTimeout(searchTimer);
    rememberPosition();
    // Reopening the same section, or typing more of a search, isn't a new page.
    const samePage = state.breadcrumbs.length === 1 && state.currentHierarchy === hierarchy;
    state.currentHierarchy = hierarchy;
    state.currentSessionKey = `s_${hierarchy}_${Date.now()}`;
    state.currentInput = input;
    state.breadcrumbs = [{ title: '' }];
    saveEntry(!replace && !samePage);
    showSection();
    setLoading();
    try {
      const r = await api('/api/browse', {
        hierarchy, session_key: state.currentSessionKey, pop_all: true, input,
        zone_or_output_id: state.selectedZoneId || undefined,
      });
      if (token !== navToken) return;
      if (r.is_error) throw new Error(r.message || 'Roon returned an error.');
      await loadCurrent(token);
    } catch (e) {
      if (token === navToken) renderError(e.message, () => navigateRoot(hierarchy, input, { replace: true }));
    }
  }

  // Reopen a page from its history entry.
  async function restore(entry) {
    const token = ++navToken;
    clearTimeout(searchTimer);
    state.currentHierarchy = entry.hierarchy;
    state.currentSessionKey = entry.sessionKey;
    state.currentInput = entry.input;
    state.breadcrumbs = entry.crumbs;
    showSection();
    setLoading();
    const here = state.breadcrumbs[state.breadcrumbs.length - 1];
    try {
      await goToLevel(state.breadcrumbs.length - 1, token);
      if (token !== navToken) return;
      await loadCurrent(token, here.loaded);
      if (token === navToken) $('#content').scrollTop = here.scroll || 0;
    } catch {
      // Roon has forgotten this session, so start the section again.
      if (token === navToken) navigateRoot(entry.hierarchy, entry.input, { replace: true });
    }
  }

  // Put Roon's browse session at the level of a breadcrumb, wherever it is now.
  async function goToLevel(target, token) {
    let level = (await loadPage(0, 1)).list?.level;
    if (level == null) throw new Error('Roon returned an error.');
    const step = async (body) => {
      const r = await api('/api/browse', {
        hierarchy: state.currentHierarchy,
        session_key: state.currentSessionKey,
        zone_or_output_id: state.selectedZoneId || undefined,
        ...body,
      });
      if (r.is_error || r.action !== 'list') throw new Error(r.message || 'Roon returned an error.');
    };
    if (token === navToken && level > target) await step({ pop_levels: level - target });
    while (token === navToken && level < target) {
      level += 1;
      await step({ item_key: state.breadcrumbs[level].key });
    }
  }

  function showSection() {
    // Leave the box alone while it already says this, so typing a space isn't undone.
    const term = state.currentHierarchy === 'search' ? state.currentInput || '' : '';
    if ($('#search-input').value.trim() !== term) $('#search-input').value = term;
    highlightNav(state.currentHierarchy);
  }

  function loadPage(offset, count = PAGE_SIZE) {
    return api('/api/browse/load', {
      hierarchy: state.currentHierarchy,
      session_key: state.currentSessionKey,
      offset, count,
    });
  }

  // Load the current list, with at least `want` items if it has that many.
  async function loadCurrent(token, want = 0) {
    const r = await loadPage(0);
    const items = r.items || [];
    while (token === navToken && items.length < Math.min(want, r.list?.count || 0)) {
      const next = (await loadPage(items.length)).items || [];
      if (!next.length) break;
      items.push(...next);
    }
    if (token !== navToken) return;
    state.currentList = r.list;
    state.currentItems = items;
    if (r.list?.title) state.breadcrumbs[state.breadcrumbs.length - 1].title = r.list.title;
    saveEntry();
    renderBrowse();
  }

  // Reload the page we're on after an action, keeping the scroll position.
  async function refreshPage(token) {
    const here = state.breadcrumbs[state.breadcrumbs.length - 1];
    await goToLevel(state.breadcrumbs.length - 1, token);
    if (token !== navToken) return;
    await loadCurrent(token, here.loaded);
    if (token === navToken) $('#content').scrollTop = here.scroll || 0;
  }

  function doneMessage(item) {
    const known = {
      'Play Now': 'Playing now', 'Add Next': 'Playing next',
      'Queue': 'Added to the queue', 'Start Radio': 'Radio started',
    }[item.title];
    if (known) return known;
    if (state.currentHierarchy === 'internet_radio') return `Playing ${item.title}`;
    return item.title ? `${item.title}: done` : 'Done';
  }

  async function selectItem(item) {
    // Send the item key. Server returns either a new list, an action_list, or executes immediately.
    const token = ++navToken;
    rememberPosition();
    setLoading();
    try {
      const r = await api('/api/browse', {
        hierarchy: state.currentHierarchy,
        session_key: state.currentSessionKey,
        item_key: item.item_key,
        zone_or_output_id: state.selectedZoneId || undefined,
      });
      if (token !== navToken) return;
      const level = state.breadcrumbs.length - 1;
      if (r.is_error) {
        toast(r.message || `Couldn’t open ${item.title || 'that item'}.`, true);
        await refreshPage(token);
      } else if (r.action === 'list' && (r.list?.level ?? level + 1) > level) {
        state.breadcrumbs.push({ title: item.title || '...', key: item.item_key });
        saveEntry(true);
        await loadCurrent(token);
      } else {
        // It did something. Roon may also answer with the list we're already on.
        toast(r.action === 'message' && r.message ? r.message : doneMessage(item));
        // A play menu has served its purpose, so return to the album or track list.
        if (state.currentList?.hint === 'action_list' && level > 0) history.back();
        else await refreshPage(token);
      }
    } catch (e) {
      if (token === navToken) renderError(e.message, () => restore(historyEntry()));
    }
  }

  // The Play button on an album or playlist: open its play menu, choose Play
  // Now and come back, without showing the menu.
  async function playAll(item, title) {
    if (!state.selectedZoneId) { toast('There’s no zone to play in.', true); return; }
    const token = ++navToken;
    rememberPosition();
    const content = $('#content');
    content.inert = true;
    const open = (key) => api('/api/browse', {
      hierarchy: state.currentHierarchy,
      session_key: state.currentSessionKey,
      item_key: key,
      zone_or_output_id: state.selectedZoneId,
    });
    let failure = null;
    try {
      const menu = await open(item.item_key);
      if (token !== navToken) return;
      if (menu.is_error) throw new Error(menu.message);
      if (menu.list?.hint === 'action_list') {
        const actions = (await loadPage(0, 20)).items || [];
        if (token !== navToken) return;
        const play = actions.find(i => i.title === 'Play Now') || actions.find(i => i.hint === 'action');
        if (!play) throw new Error();
        const r = await open(play.item_key);
        if (r.is_error) throw new Error(r.message);
      }
    } catch (e) {
      failure = e.message || `Couldn’t play ${title}.`;
    }
    if (token !== navToken) return;
    toast(failure || `Playing ${title}`, !!failure);
    try {
      await refreshPage(token);
    } catch (e) {
      if (token === navToken) renderError(e.message, () => restore(historyEntry()));
    } finally {
      if (token === navToken) content.inert = false;
    }
  }

  function popTo(index) {
    const levels = state.breadcrumbs.length - 1 - index;
    if (index >= 0 && levels > 0) history.go(-levels);
  }

  function setLoading() {
    // Keep the old list on screen briefly so quick loads don't flash.
    state.shown = false;
    const c = $('#content');
    c.inert = true;
    c.setAttribute('aria-busy', 'true');
    loadMoreObserver?.disconnect();
    clearTimeout(loadingTimer);
    loadingTimer = setTimeout(() => {
      c.replaceChildren(el('div', { class: 'loading', role: 'status', 'aria-label': 'Loading' },
        el('span', { class: 'dot' }), el('span', { class: 'dot' }), el('span', { class: 'dot' })));
    }, 250);
  }

  // Swap in finished content, moving focus to its heading if focus was lost with the old view.
  function showContent(...nodes) {
    clearTimeout(loadingTimer);
    const c = $('#content');
    c.inert = false;
    c.removeAttribute('aria-busy');
    c.replaceChildren(...nodes);
    c.scrollTop = 0;
    if (document.activeElement === document.body || !document.activeElement) {
      c.querySelector('[tabindex="-1"]')?.focus({ preventScroll: true });
    }
  }

  function renderError(msg, retry) {
    renderBreadcrumbs();
    showContent(el('div', { class: 'empty', role: 'alert' },
      el('h1', { class: 'em-title', tabindex: '-1' }, 'Couldn’t load this page'),
      el('div', {}, msg || 'Unknown error'),
      retry ? el('button', { type: 'button', class: 'primary-btn', onclick: retry }, 'Try again') : null
    ));
  }

  function highlightNav(hierarchy) {
    $$('.nav-item').forEach(b => {
      const active = b.dataset.hierarchy === hierarchy;
      b.classList.toggle('active', active);
      if (active) {
        b.setAttribute('aria-current', 'page');
        b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } else b.removeAttribute('aria-current');
    });
  }

  function renderBreadcrumbs() {
    const bc = $('#breadcrumbs');
    bc.innerHTML = '';
    state.breadcrumbs.forEach((b, i) => {
      if (i > 0) bc.appendChild(el('span', { class: 'sep' }, '/'));
      const last = i === state.breadcrumbs.length - 1;
      const btn = el(last ? 'span' : 'button', {
        class: `crumb ${last ? 'last' : ''}`,
        title: b.title,
        'aria-current': last ? 'page' : null,
        onclick: last ? null : () => popTo(i),
      }, b.title || '...');
      bc.appendChild(btn);
    });
    $('#back-btn').disabled = state.breadcrumbs.length <= 1;
  }

  function renderBrowse() {
    renderBreadcrumbs();

    const title = state.currentList?.title || state.breadcrumbs[state.breadcrumbs.length - 1]?.title || '';
    const subtitle = state.currentList?.subtitle || '';
    const cover = state.currentList?.image_key;
    let items = state.currentItems;
    let total = Math.max(state.currentList?.count || 0, items.length);

    // Roon says "nothing found" with a dummy item.
    if (items.length === 1 && !items[0].hint && /^no results$/i.test(items[0].title || '')) { items = []; total = 0; }

    // Albums, playlists and the like start with "Play Album", which becomes a button.
    const isMenu = state.currentList?.hint === 'action_list';
    const play = !isMenu && items[0]?.hint === 'action_list' && /^play /i.test(items[0].title) ? items[0] : null;
    const listed = play ? items.slice(1) : items;
    const count = play ? total - 1 : total;
    const noun = play && listed.length && listed.every(i => i.hint === 'action_list') ? 'track' : 'item';

    const header = el('div', { class: `list-header ${cover ? 'has-cover' : ''}` },
      cover ? el('div', { class: 'list-cover' }, artwork(cover, 320, () => el('span', { class: 'placeholder', 'aria-hidden': 'true' }, initial(title)))) : null,
      el('div', { class: 'list-heading' },
        el('h1', { tabindex: '-1' }, title),
        subtitle ? el('div', { class: 'list-sub' }, subtitle) : null,
        play ? el('div', { class: 'list-actions' },
          el('button', { type: 'button', class: 'primary-btn play-all', 'aria-label': play.title, onclick: () => playAll(play, title) },
            icon('<path fill="currentColor" stroke="none" d="M8 5v14l11-7z"/>'), 'Play'),
          el('button', { type: 'button', class: 'ghost-btn', onclick: () => selectItem(play) }, 'More options')
        ) : null
      ),
      count && !isMenu ? el('div', { class: 'count' }, `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`) : null
    );

    if (!listed.length && !play) {
      const query = state.currentHierarchy === 'search' && state.breadcrumbs.length <= 1 ? state.currentInput : '';
      showContent(header, el('div', { class: 'empty' },
        el('div', { class: 'em-title' }, query ? `No results for “${query}”` : 'Nothing here yet'),
        el('div', {}, query ? 'Check the spelling, or try an artist or album name.' : 'Anything you add in Roon will show up here.')
      ));
      state.shown = true;
      return;
    }

    // Artwork grid for things you open, such as albums and artists. Tracks read better as rows.
    const withArt = listed.filter(i => i.image_key).length;
    const tracks = listed.filter(i => i.hint === 'action_list').length;
    state.tileMode = withArt >= Math.max(4, listed.length * 0.5) && tracks < listed.length * 0.5;
    const container = el('div', {
      class: state.tileMode ? 'tile-grid' : `row-list ${withArt ? '' : 'no-art'}`,
    });
    appendItems(container, listed);
    showContent(header, container);
    state.shown = true;
    if (items.length < total) watchForMore(container, total);
  }

  function appendItems(container, items) {
    container.append(...items.map(state.tileMode ? renderTile : renderRow));
  }

  // Load the next page when the end of the list comes into view.
  function watchForMore(container, total) {
    const token = navToken;
    const sentinel = el('div', { class: 'load-more' }, 'Loading more…');
    container.after(sentinel);
    loadMoreObserver?.disconnect();
    let busy = false;
    const more = async () => {
      if (busy || token !== navToken) return;
      busy = true;
      try {
        const r = await loadPage(state.currentItems.length);
        if (token !== navToken) return;
        const items = r.items || [];
        state.currentItems.push(...items);
        appendItems(container, items);
        busy = false;
        if (!items.length || state.currentItems.length >= total) {
          loadMoreObserver.disconnect();
          sentinel.remove();
        } else {
          // Re-observe so it fires again if the sentinel is still in view.
          loadMoreObserver.unobserve(sentinel);
          loadMoreObserver.observe(sentinel);
        }
      } catch {
        if (token !== navToken) return;
        loadMoreObserver.disconnect();
        sentinel.replaceChildren(el('button', {
          type: 'button',
          class: 'ghost-btn',
          onclick: () => { sentinel.remove(); watchForMore(container, total); }
        }, 'Couldn’t load more. Try again'));
      }
    };
    loadMoreObserver = new IntersectionObserver(
      (entries) => { if (entries.some(e => e.isIntersecting)) more(); },
      { root: $('#content'), rootMargin: '600px' }
    );
    loadMoreObserver.observe(sentinel);
  }

  function renderTile(item) {
    const placeholder = () => el('span', { class: 'placeholder', 'aria-hidden': 'true' }, initial(item.title));
    return el('button', {
      type: 'button',
      class: 'tile',
      title: [item.title, item.subtitle].filter(Boolean).join(' · '),
      disabled: item.item_key ? null : '',
      onclick: () => selectItem(item),
    },
      el('span', { class: 'tile-art' }, artwork(item.image_key, 320, placeholder, { loading: 'lazy' })),
      el('span', { class: 'tile-title' }, item.title || ''),
      item.subtitle ? el('span', { class: 'tile-sub' }, item.subtitle) : null
    );
  }

  function renderRow(item) {
    if (item.hint === 'header' || !item.item_key) {
      return el('div', { class: 'row-heading' }, item.title || '');
    }
    const placeholder = () => el('span', { class: 'row-art-ph', 'aria-hidden': 'true' }, initial(item.title));
    const trailing = item.hint === 'list' ? icon('<path d="M9 18l6-6-6-6"/>')
      : item.hint === 'action_list' ? icon('<path stroke-width="3" stroke-linecap="round" d="M5 12h.01M12 12h.01M19 12h.01"/>')
      : null;
    return el('button', {
      type: 'button',
      class: 'row',
      onclick: () => selectItem(item),
    },
      artwork(item.image_key, 96, placeholder, { class: 'row-art', loading: 'lazy' }),
      el('span', { class: 'row-text' },
        el('span', { class: 'row-title' }, item.title || ''),
        item.subtitle ? el('span', { class: 'row-sub' }, item.subtitle) : null
      ),
      el('span', { class: 'row-hint' }, trailing)
    );
  }

  // ============== queue ==============
  async function fetchQueue() {
    // Later changes are pushed over the WebSocket; this gets the starting point.
    const zoneId = state.selectedZoneId;
    if (!zoneId) { state.queue = []; renderQueue(); return; }
    try {
      const r = await api(`/api/zones/${zoneId}/queue`);
      if (zoneId !== state.selectedZoneId) return;
      state.queue = r.items || [];
      renderQueue();
    } catch { /* the next queue push will fill it in */ }
  }

  function renderQueue() {
    const list = $('#queue-list');
    list.innerHTML = '';
    if (!state.queue.length) {
      list.appendChild(el('div', { class: 'queue-empty' }, 'Nothing queued in this zone. Pick an album or track to start.'));
      return;
    }
    // Roon's queue starts with the track that's on now.
    const zone = selectedZone();
    state.queue.forEach((item, i) => {
      const current = i === 0 && !!zone?.now_playing;
      const row = el(current ? 'div' : 'button', {
        type: current ? null : 'button',
        class: `queue-item ${current ? 'current' : ''}`,
        'aria-current': current ? 'true' : null,
        title: current ? null : `Play from ${item.title || 'here'}`,
        onclick: current ? null : () => act(
          `/api/zones/${state.selectedZoneId}/queue/${item.queue_item_id}/play`, {}, 'Couldn’t jump to that track.'),
      },
        artwork(item.image_key, 96, () => el('span', { class: 'row-art-ph', 'aria-hidden': 'true' }, initial(item.title)), { loading: 'lazy' }),
        el('span', { class: 'qi-text' },
          current ? el('span', { class: 'qi-now' }, 'Current track') : null,
          el('span', { class: 'qi-title' }, item.title || ''),
          el('span', { class: 'qi-sub' }, [item.line2, item.line3].filter(Boolean).join(' · '))
        ),
        item.length ? el('span', { class: 'qi-time' }, fmtTime(item.length)) : null
      );
      list.appendChild(row);
    });
  }

  function queueOpen() { return $('#queue-panel').classList.contains('open'); }
  function setQueueOpen(open) {
    const panel = $('#queue-panel');
    panel.classList.toggle('open', open);
    panel.inert = !open;
    $('#queue-btn').classList.toggle('active', open);
    $('#queue-btn').setAttribute('aria-expanded', String(open));
    (open ? $('#queue-close') : $('#queue-btn')).focus();
  }

  // ============== search ==============
  let searchTimer = null;
  function onSearchInput(value) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(value), 350);
  }
  function runSearch(value) {
    clearTimeout(searchTimer);
    const v = (value || '').trim();
    // Roon search is its own hierarchy that takes a string `input`
    if (v) navigateRoot('search', v);
  }

  // ============== events: transport, etc. ==============
  function bindUI() {
    // Sidebar nav
    $('#nav').addEventListener('click', (ev) => {
      const b = ev.target.closest('.nav-item');
      if (!b) return;
      if (b.dataset.hierarchy === 'search') {
        // Roon's search needs a term, so start in the search box.
        $('#search-input').focus();
        $('#search-input').select();
        return;
      }
      navigateRoot(b.dataset.hierarchy);
    });

    // Browser Back and Forward, and links typed into the address bar
    history.scrollRestoration = 'manual';
    window.addEventListener('popstate', (ev) => {
      if (ev.state?.roon) restore(ev.state);
      else openFromUrl();
    });
    window.addEventListener('pagehide', rememberPosition);

    // Topbar
    $('#back-btn').addEventListener('click', () => popTo(state.breadcrumbs.length - 2));
    $('#search-input').addEventListener('input', (ev) => onSearchInput(ev.target.value));
    $('#search-input').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') runSearch(ev.target.value); });

    // Transport
    $('#play-btn').addEventListener('click', () => {
      if (!state.selectedZoneId) return;
      act(`/api/zones/${state.selectedZoneId}/control`, { action: 'playpause' }, 'Couldn’t change playback.');
    });
    $('#prev-btn').addEventListener('click', () => state.selectedZoneId && act(`/api/zones/${state.selectedZoneId}/control`, { action: 'previous' }, 'Couldn’t skip back.'));
    $('#next-btn').addEventListener('click', () => state.selectedZoneId && act(`/api/zones/${state.selectedZoneId}/control`, { action: 'next' }, 'Couldn’t skip ahead.'));
    $('#shuffle-btn').addEventListener('click', () => {
      const z = selectedZone(); if (!z) return;
      const next = !z.settings?.shuffle;
      act(`/api/zones/${state.selectedZoneId}/shuffle`, { on: next }, 'Couldn’t change shuffle.');
    });
    $('#repeat-btn').addEventListener('click', () => {
      const z = selectedZone(); if (!z) return;
      const cur = z.settings?.loop || 'disabled';
      // Cycle: disabled -> loop -> loop_one -> disabled
      const nextMode = cur === 'disabled' ? 'loop'
                     : cur === 'loop' ? 'loop_one'
                     : 'disabled';
      act(`/api/zones/${state.selectedZoneId}/repeat`, { mode: nextMode }, 'Couldn’t change repeat.');
    });

    // Seek and volume bars. `input` fires while dragging, `change` once the
    // value is settled, for mouse, touch and keyboard alike.
    const bindRange = (bar, dragKey, onInput, onCommit) => {
      const release = () => setTimeout(() => { state[dragKey] = false; }, 0);
      bar.addEventListener('pointerdown', () => { state[dragKey] = true; });
      bar.addEventListener('input', () => {
        state[dragKey] = true;
        const v = Number(bar.value);
        bar.style.setProperty('--val', `${(v / (Number(bar.max) || 1)) * 100}%`);
        onInput(v);
      });
      bar.addEventListener('change', () => { state[dragKey] = false; onCommit(Number(bar.value)); });
      // `change` doesn't fire if the bar is let go where it started.
      ['pointerup', 'pointercancel', 'touchend', 'blur'].forEach(t => bar.addEventListener(t, release));
    };

    bindRange($('#seek-bar'), 'seekDragging',
      (v) => setSeekText(v, Number($('#seek-bar').max)),
      (v) => {
        state.seekPosition = v;
        state.seekUpdatedAt = performance.now();
        if (state.selectedZoneId) act(`/api/zones/${state.selectedZoneId}/seek`, { seconds: Math.round(v) }, 'Couldn’t seek in this track.');
      });

    bindRange($('#volume-bar'), 'volumeDragging', () => {}, (v) => {
      const out = selectedZone()?.outputs?.[0];
      if (out) act(`/api/outputs/${out.output_id}/volume`, { value: v }, 'Couldn’t change the volume.');
    });
    $('#mute-btn').addEventListener('click', () => {
      const out = selectedZone()?.outputs?.[0];
      if (out) act(`/api/outputs/${out.output_id}/mute`, { mute: !out.volume?.is_muted }, 'Couldn’t change mute.');
    });

    // Album art size
    $('#player-cover').addEventListener('click', toggleCoverSize);
    shortWindow.addEventListener('change', applyCoverSize);
    applyCoverSize();

    // Zone picker / queue
    $('#zone-picker-btn').addEventListener('click', () => setZonePicker(!zonePickerOpen()));
    document.addEventListener('click', (ev) => {
      if (zonePickerOpen() && !ev.target.closest('.zone-picker')) setZonePicker(false);
    });
    $('#queue-btn').addEventListener('click', () => setQueueOpen(!queueOpen()));
    $('#queue-close').addEventListener('click', () => setQueueOpen(false));

    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      if (!$('#action-sheet').classList.contains('hidden')) closeSheet();
      else if (zonePickerOpen()) { setZonePicker(false); $('#zone-picker-btn').focus(); }
      else if (queueOpen()) setQueueOpen(false);
    });

    // Setup modal
    $('#discover-btn').addEventListener('click', discoverCores);
    $('#manual-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      const host = $('#manual-host').value.trim();
      const port = $('#manual-port').value.trim() || '9330';
      if (!host) { $('#setup-error').textContent = 'Enter the Core’s host name or IP address.'; $('#manual-host').focus(); return; }
      connectTo(host, port);
    });

    // Action sheet cancel
    $('#action-sheet-cancel').addEventListener('click', closeSheet);
    $('#action-sheet').addEventListener('click', (ev) => { if (ev.target === ev.currentTarget) closeSheet(); });

    // Group button (basic ungrouped — opens sheet of pairs)
    $('#group-btn').addEventListener('click', openGroupSheet);
  }

  function openSheet() {
    sheetReturnFocus = document.activeElement;
    $('#action-sheet').classList.remove('hidden');
    $('#app').inert = true;
    $('#action-sheet button').focus();
  }
  function closeSheet() {
    $('#action-sheet').classList.add('hidden');
    $('#app').inert = false;
    sheetReturnFocus?.focus();
  }

  function openGroupSheet() {
    // Small sheet that lets you group/ungroup outputs of the current zone.
    const list = $('#action-sheet-list');
    const z = selectedZone();
    const myOuts = z?.outputs || [];
    $('#action-sheet-title').textContent = z ? `Group ${z.display_name}` : 'Group outputs';
    list.innerHTML = '';

    const option = (label, path, ids, failure) => list.appendChild(el('button', {
      type: 'button',
      onclick: () => { closeSheet(); act(path, { output_ids: ids }, failure); }
    }, label));

    if (myOuts.length > 1) {
      option('Ungroup all outputs in this zone', '/api/ungroup', myOuts.map(o => o.output_id), 'Couldn’t ungroup these outputs.');
    }

    // Only offer outputs Roon says can join this one.
    const groupable = state.outputs.find(o => o.output_id === myOuts[0]?.output_id)?.can_group_with_output_ids;
    const candidates = !myOuts.length ? [] : state.outputs.filter(o =>
      !myOuts.find(x => x.output_id === o.output_id) &&
      (!Array.isArray(groupable) || groupable.includes(o.output_id)));
    if (candidates.length) list.appendChild(el('div', { class: 'zp-section' }, 'Add an output'));
    candidates.forEach(o => option(o.display_name || 'Output', '/api/group',
      [...myOuts.map(x => x.output_id), o.output_id], `Couldn’t group with ${o.display_name}.`));

    if (!candidates.length) {
      list.appendChild(el('div', { class: 'sheet-note' }, 'No other outputs can be grouped with this zone.'));
    }
    openSheet();
  }

  // ============== boot ==============
  async function init() {
    bindUI();
    connectWS();
    try {
      const s = await api('/api/status');
      if (s.core === 'none') showSetupModal();
    } catch {
      showSetupModal();
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
