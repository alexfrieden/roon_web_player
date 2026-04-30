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
    connected: false,
    zones: [],
    outputs: [],
    selectedZoneId: null,
    queue: [],
    queueZoneId: null,
    seekPosition: null,         // tracked between websocket events
    seekUpdatedAt: 0,
    seekDragging: false,
    volumeDragging: false,
    breadcrumbs: [],            // [{title, hierarchy, sessionKey, popLevels}]
    currentList: null,
    currentItems: [],
    currentHierarchy: 'browse',
    currentSessionKey: 'default',
    pendingActionItem: null,    // for action sheet
  };

  let ws = null;
  let wsReconnectTimer = null;
  let seekTickTimer = null;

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
  const imgUrl = (key, w = 200, h = 200) => key ? `/api/image/${encodeURIComponent(key)}?width=${w}&height=${h}` : null;

  async function api(path, body = null, method = body ? 'POST' : 'GET') {
    const opts = { method, headers: {} };
    if (body) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(path, opts);
    if (!r.ok) {
      let msg = r.statusText;
      try { msg = (await r.json()).detail || msg; } catch {}
      throw new Error(msg);
    }
    return r.headers.get('content-type')?.includes('json') ? r.json() : null;
  }

  // ============== websocket ==============
  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);

    ws.addEventListener('open', () => {
      clearTimeout(wsReconnectTimer);
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleWSMessage(msg);
    });
    ws.addEventListener('close', () => {
      ws = null;
      wsReconnectTimer = setTimeout(connectWS, 1500);
    });
    ws.addEventListener('error', () => { try { ws.close(); } catch {} });
  }

  function handleWSMessage(msg) {
    switch (msg.type) {
      case 'init':
        state.connected = msg.connected;
        state.zones = msg.zones || [];
        state.outputs = msg.outputs || [];
        ensureSelectedZone();
        renderZones();
        renderPlayer();
        if (!state.connected) showSetupModal();
        else {
          hideSetupModal();
          // If we never loaded the browse view, do it now.
          if (!state.currentList) navigateRoot('browse');
        }
        break;
      case 'state':
        state.zones = msg.zones || state.zones;
        state.outputs = msg.outputs || state.outputs;
        ensureSelectedZone();
        renderZones();
        renderPlayer();
        break;
      case 'queue':
        if (msg.zone_id === state.selectedZoneId) {
          state.queue = msg.items || [];
          state.queueZoneId = msg.zone_id;
          renderQueue();
        }
        break;
    }
  }

  function ensureSelectedZone() {
    if (state.selectedZoneId && state.zones.find(z => z.zone_id === state.selectedZoneId)) return;
    // Prefer one that is playing
    const playing = state.zones.find(z => z.state === 'playing');
    state.selectedZoneId = (playing || state.zones[0])?.zone_id || null;
  }

  // ============== setup modal ==============
  function showSetupModal() { $('#setup-modal').classList.remove('hidden'); }
  function hideSetupModal() { $('#setup-modal').classList.add('hidden'); }

  async function discoverCores() {
    const status = $('#discover-status');
    const out = $('#discover-results');
    status.textContent = 'Searching the local network…';
    out.innerHTML = '';
    try {
      const r = await api('/api/discover');
      if (!r.servers.length) {
        status.textContent = 'No Roon Cores found. Use manual entry below.';
        return;
      }
      status.textContent = `Found ${r.servers.length} core(s).`;
      r.servers.forEach(s => {
        const row = el('div', { class: 'core' },
          el('span', {}, `${s.host}:${s.port}`),
          el('button', { onclick: () => connectTo(s.host, s.port) }, 'Connect')
        );
        out.appendChild(row);
      });
    } catch (e) {
      status.textContent = 'Discovery failed: ' + e.message;
    }
  }

  async function connectTo(host, port) {
    const err = $('#setup-error');
    err.textContent = `Connecting to ${host}:${port}… If this is the first time, look in Roon → Settings → Extensions and click Enable. This can take ~30s.`;
    try {
      await api('/api/connect', { host, port: Number(port) });
      err.textContent = '';
      hideSetupModal();
      // Refresh data
      const z = await api('/api/zones');
      state.zones = z.zones; state.outputs = z.outputs; state.connected = true;
      ensureSelectedZone();
      renderZones(); renderPlayer();
      navigateRoot('browse');
    } catch (e) {
      err.textContent = e.message;
    }
  }

  // ============== zones / outputs / player ==============
  function selectedZone() { return state.zones.find(z => z.zone_id === state.selectedZoneId); }

  function renderZones() {
    // Sidebar zone rail
    const list = $('#zone-rail-list');
    list.innerHTML = '';
    state.zones.forEach(z => {
      const card = el('div', {
        class: `zone-card ${z.state || ''} ${z.zone_id === state.selectedZoneId ? 'active' : ''}`,
        onclick: () => { state.selectedZoneId = z.zone_id; state.queue = []; renderZones(); renderPlayer(); fetchQueueIfNeeded(); }
      },
        el('div', { class: 'zc-name' }, z.display_name || 'Zone'),
        el('div', { class: 'zc-state' },
          el('span', { class: 'dot' }),
          z.now_playing?.three_line?.line1 ? z.now_playing.three_line.line1 : (z.state || 'stopped')
        )
      );
      list.appendChild(card);
    });

    // Player zone-picker label
    const z = selectedZone();
    $('#zone-picker-name').textContent = z?.display_name || 'No zone';
  }

  function renderPlayer() {
    const z = selectedZone();
    const np = z?.now_playing;
    const cover = $('#player-cover');
    cover.innerHTML = '';
    const imgKey = np?.image_key;
    if (imgKey) {
      cover.appendChild(el('img', { src: imgUrl(imgKey, 128, 128), alt: '' }));
    } else {
      cover.appendChild(el('div', { class: 'cover-fallback' }, '♪'));
    }

    $('#np-title').textContent = np?.three_line?.line1 || np?.one_line?.line1 || 'Nothing playing';
    $('#np-artist').textContent = np?.three_line?.line2 || '';
    $('#np-album').textContent = np?.three_line?.line3 || '';
    $('#np-album-sep').style.display = (np?.three_line?.line2 && np?.three_line?.line3) ? '' : 'none';

    // Play / pause icon swap
    const playing = z?.state === 'playing';
    $('#play-icon').innerHTML = playing
      ? '<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>'
      : '<path d="M8 5v14l11-7z"/>';

    // Disabled states
    $('#prev-btn').disabled = !z?.is_previous_allowed;
    $('#next-btn').disabled = !z?.is_next_allowed;
    $('#play-btn').disabled = !(z?.is_play_allowed || z?.is_pause_allowed);
    $('#seek-bar').disabled = !z?.is_seek_allowed;

    // Shuffle / repeat indicators
    $('#shuffle-btn').classList.toggle('active', !!z?.settings?.shuffle);
    const loop = z?.settings?.loop;
    const repeatBtn = $('#repeat-btn');
    repeatBtn.classList.toggle('active', loop && loop !== 'disabled');
    repeatBtn.classList.toggle('one', loop === 'loop_one');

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
    }
    $('#time-now').textContent = fmtTime(seek);
    $('#time-total').textContent = fmtTime(length);

    // Volume from primary output
    const out = z?.outputs?.[0];
    const vol = out?.volume;
    if (vol && !state.volumeDragging) {
      const bar = $('#volume-bar');
      const min = vol.min ?? 0, max = vol.max ?? 100;
      bar.min = min; bar.max = max; bar.value = vol.value ?? min;
      const pct = max > min ? ((vol.value - min) / (max - min)) * 100 : 0;
      bar.style.setProperty('--val', `${pct}%`);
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
        }
        $('#time-now').textContent = fmtTime(cur);
      }, 500);
    }
  }

  // ============== zone picker menu ==============
  function toggleZonePicker() {
    const menu = $('#zone-picker-menu');
    if (menu.classList.contains('hidden')) {
      buildZonePickerMenu();
      menu.classList.remove('hidden');
      setTimeout(() => document.addEventListener('click', closeZonePickerOnOutside), 0);
    } else {
      menu.classList.add('hidden');
    }
  }
  function closeZonePickerOnOutside(ev) {
    if (!ev.target.closest('.zone-picker')) {
      $('#zone-picker-menu').classList.add('hidden');
      document.removeEventListener('click', closeZonePickerOnOutside);
    }
  }
  function buildZonePickerMenu() {
    const menu = $('#zone-picker-menu');
    menu.innerHTML = '';
    menu.appendChild(el('div', { class: 'zp-section' }, 'Switch zone'));
    state.zones.forEach(z => {
      const item = el('div', {
        class: `zp-item ${z.zone_id === state.selectedZoneId ? 'active' : ''}`,
        onclick: () => { state.selectedZoneId = z.zone_id; state.queue = []; renderZones(); renderPlayer(); fetchQueueIfNeeded(); $('#zone-picker-menu').classList.add('hidden'); }
      },
        el('div', {}, z.display_name),
        el('div', { class: 'zp-state' }, z.now_playing?.three_line?.line1 || (z.state || 'idle'))
      );
      menu.appendChild(item);
    });
    if (state.zones.length > 1 && state.selectedZoneId) {
      menu.appendChild(el('div', { class: 'zp-section' }, 'Transfer playback to'));
      state.zones.filter(z => z.zone_id !== state.selectedZoneId).forEach(z => {
        const item = el('div', {
          class: 'zp-item',
          onclick: async () => { await api(`/api/zones/${state.selectedZoneId}/transfer`, { to_zone_id: z.zone_id }); $('#zone-picker-menu').classList.add('hidden'); }
        }, '→ ' + z.display_name);
        menu.appendChild(item);
      });
    }
  }

  // ============== browse / navigation ==============
  async function navigateRoot(hierarchy) {
    state.currentHierarchy = hierarchy;
    state.currentSessionKey = `s_${hierarchy}_${Date.now()}`;
    state.breadcrumbs = [];
    setLoading();
    try {
      const r = await api('/api/browse', {
        hierarchy, session_key: state.currentSessionKey, pop_all: true,
        zone_or_output_id: state.selectedZoneId || undefined,
      });
      if (r.is_error) { renderError(r.message || 'Browse error'); return; }
      await loadCurrent();
    } catch (e) { renderError(e.message); }
    highlightNav(hierarchy);
  }

  async function loadCurrent() {
    const r = await api('/api/browse/load', {
      hierarchy: state.currentHierarchy,
      session_key: state.currentSessionKey,
      offset: 0, count: 200,
    });
    state.currentList = r.list;
    state.currentItems = r.items || [];
    if (state.currentList?.title) {
      // Update breadcrumb tail to match current list title
      if (state.breadcrumbs.length === 0) state.breadcrumbs.push({ title: state.currentList.title });
      else state.breadcrumbs[state.breadcrumbs.length - 1].title = state.currentList.title;
    }
    renderBrowse();
  }

  async function selectItem(item) {
    // Send the item key. Server returns either a new list, an action_list, or executes immediately.
    setLoading();
    try {
      const r = await api('/api/browse', {
        hierarchy: state.currentHierarchy,
        session_key: state.currentSessionKey,
        item_key: item.item_key,
        zone_or_output_id: state.selectedZoneId || undefined,
      });
      if (r.is_error) { renderError(r.message || 'Action failed'); return; }
      if (r.action === 'list') {
        state.breadcrumbs.push({ title: item.title || '...' });
        await loadCurrent();
      } else if (r.action === 'message') {
        // Re-render previous list with a small toast
        await loadCurrent();
        flashStatus(r.message || 'OK');
      } else if (r.action === 'replace_item' || r.action === 'remove_item') {
        await loadCurrent();
      } else if (r.action === 'none') {
        // Nothing more to do — refresh
        await loadCurrent();
        flashStatus('Done');
      } else {
        // Default: try loading again
        await loadCurrent();
      }
    } catch (e) { renderError(e.message); }
  }

  async function navigateBack() {
    if (state.breadcrumbs.length <= 1) return;
    state.breadcrumbs.pop();
    setLoading();
    try {
      await api('/api/browse', {
        hierarchy: state.currentHierarchy,
        session_key: state.currentSessionKey,
        pop_levels: 1,
        zone_or_output_id: state.selectedZoneId || undefined,
      });
      await loadCurrent();
    } catch (e) { renderError(e.message); }
  }

  function setLoading() {
    $('#content').innerHTML = '';
    $('#content').appendChild(el('div', { class: 'loading' },
      el('span', { class: 'dot' }), el('span', { class: 'dot' }), el('span', { class: 'dot' })));
  }

  function renderError(msg) {
    $('#content').innerHTML = '';
    $('#content').appendChild(el('div', { class: 'empty' },
      el('div', { class: 'em-title' }, 'Something went wrong'),
      el('div', {}, msg || 'Unknown error')
    ));
  }

  function flashStatus(msg) {
    // Tiny feedback: append a transient line to the list header
    const hdr = $('#content .list-header .count');
    if (hdr) {
      const prev = hdr.textContent;
      hdr.textContent = msg;
      setTimeout(() => { hdr.textContent = prev; }, 1500);
    }
  }

  function highlightNav(hierarchy) {
    $$('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.hierarchy === hierarchy));
  }

  function renderBreadcrumbs() {
    const bc = $('#breadcrumbs');
    bc.innerHTML = '';
    state.breadcrumbs.forEach((b, i) => {
      if (i > 0) bc.appendChild(el('span', { class: 'sep' }, '/'));
      const last = i === state.breadcrumbs.length - 1;
      const btn = el('button', {
        class: `crumb ${last ? 'last' : ''}`,
        onclick: last ? null : async () => {
          const stepsBack = state.breadcrumbs.length - 1 - i;
          for (let n = 0; n < stepsBack; n++) state.breadcrumbs.pop();
          setLoading();
          try {
            await api('/api/browse', {
              hierarchy: state.currentHierarchy,
              session_key: state.currentSessionKey,
              pop_levels: stepsBack,
            });
            await loadCurrent();
          } catch (e) { renderError(e.message); }
        }
      }, b.title || '...');
      bc.appendChild(btn);
    });
    $('#back-btn').disabled = state.breadcrumbs.length <= 1;
  }

  function renderBrowse() {
    renderBreadcrumbs();
    const c = $('#content'); c.innerHTML = '';

    const title = state.currentList?.title || state.breadcrumbs[state.breadcrumbs.length - 1]?.title || '';
    const subtitle = state.currentList?.subtitle || '';
    const count = state.currentItems.length;

    c.appendChild(el('div', { class: 'list-header' },
      el('h1', {}, title || ''),
      el('div', { class: 'count' }, `${count} item${count === 1 ? '' : 's'}${subtitle ? ' · ' + subtitle : ''}`)
    ));

    if (count === 0) {
      c.appendChild(el('div', { class: 'empty' },
        el('div', { class: 'em-title' }, 'Nothing here'),
        el('div', {}, 'This list is empty.')
      ));
      return;
    }

    // Heuristic: tile grid for items that have artwork (albums/artists), row list otherwise.
    const withArt = state.currentItems.filter(i => i.image_key).length;
    const tileMode = withArt >= Math.max(4, count * 0.5);

    if (tileMode) {
      const grid = el('div', { class: 'tile-grid' });
      state.currentItems.forEach(item => grid.appendChild(renderTile(item)));
      c.appendChild(grid);
    } else {
      const list = el('div', { class: 'row-list' });
      state.currentItems.forEach(item => list.appendChild(renderRow(item)));
      c.appendChild(list);
    }
  }

  function renderTile(item) {
    const art = el('div', { class: 'tile-art' });
    if (item.image_key) {
      art.appendChild(el('img', { src: imgUrl(item.image_key, 320, 320), loading: 'lazy', alt: '' }));
    } else {
      art.appendChild(el('div', { class: 'placeholder' }, (item.title || '?').slice(0, 1)));
    }
    art.appendChild(el('div', { class: 'play-overlay' },
      el('span', { style: 'transform: translateX(1px)' }, '▶')));

    return el('div', {
      class: 'tile',
      onclick: () => selectItem(item),
    },
      art,
      el('div', { class: 'tile-title' }, item.title || ''),
      item.subtitle ? el('div', { class: 'tile-sub' }, item.subtitle) : null
    );
  }

  function renderRow(item) {
    const left = item.image_key
      ? el('img', { class: 'row-art', src: imgUrl(item.image_key, 96, 96), loading: 'lazy', alt: '' })
      : el('div', { class: 'row-art-ph' }, (item.title || '?').slice(0, 1));
    return el('div', {
      class: 'row',
      onclick: () => selectItem(item),
    },
      left,
      el('div', {},
        el('div', { class: 'row-title' }, item.title || ''),
        item.subtitle ? el('div', { class: 'row-sub' }, item.subtitle) : null
      ),
      item.hint ? el('div', { class: 'row-hint' }, item.hint) : el('div')
    );
  }

  // ============== queue ==============
  async function fetchQueueIfNeeded() {
    // The server pushes queue updates via the queue callback; this is a no-op now.
    // Roon's queue subscription is per-zone and is registered on connect for all zones.
    state.queue = [];
    state.queueZoneId = state.selectedZoneId;
    renderQueue();
  }

  function renderQueue() {
    const list = $('#queue-list');
    list.innerHTML = '';
    if (!state.queue.length) {
      list.appendChild(el('div', { class: 'empty', style: 'padding: 30px; font-size: 13px;' }, 'Queue is empty for this zone.'));
      return;
    }
    state.queue.forEach(item => {
      const row = el('div', { class: 'queue-item' },
        item.image_key
          ? el('img', { src: imgUrl(item.image_key, 96, 96), loading: 'lazy', alt: '' })
          : el('div', { class: 'row-art-ph' }, (item.title || '?').slice(0, 1)),
        el('div', { style: 'min-width: 0;' },
          el('div', { class: 'qi-title' }, item.title || ''),
          el('div', { class: 'qi-sub' }, [item.line2, item.line3].filter(Boolean).join(' · '))
        )
      );
      list.appendChild(row);
    });
  }

  function toggleQueue() {
    $('#queue-panel').classList.toggle('hidden');
  }

  // ============== search ==============
  let searchTimer = null;
  function onSearchInput(value) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const v = (value || '').trim();
      if (!v) return;
      // Roon search is its own hierarchy that takes a string `input`
      state.currentHierarchy = 'search';
      state.currentSessionKey = `s_search_${Date.now()}`;
      state.breadcrumbs = [];
      setLoading();
      try {
        await api('/api/browse', {
          hierarchy: 'search', session_key: state.currentSessionKey,
          pop_all: true, input: v,
          zone_or_output_id: state.selectedZoneId || undefined,
        });
        await loadCurrent();
      } catch (e) { renderError(e.message); }
      highlightNav('search');
    }, 350);
  }

  // ============== events: transport, etc. ==============
  function bindUI() {
    // Sidebar nav
    $('#nav').addEventListener('click', (ev) => {
      const b = ev.target.closest('.nav-item');
      if (!b) return;
      navigateRoot(b.dataset.hierarchy);
    });

    // Topbar
    $('#back-btn').addEventListener('click', navigateBack);
    $('#search-input').addEventListener('input', (ev) => onSearchInput(ev.target.value));

    // Transport
    $('#play-btn').addEventListener('click', () => {
      if (!state.selectedZoneId) return;
      api(`/api/zones/${state.selectedZoneId}/control`, { action: 'playpause' });
    });
    $('#prev-btn').addEventListener('click', () => state.selectedZoneId && api(`/api/zones/${state.selectedZoneId}/control`, { action: 'previous' }));
    $('#next-btn').addEventListener('click', () => state.selectedZoneId && api(`/api/zones/${state.selectedZoneId}/control`, { action: 'next' }));
    $('#shuffle-btn').addEventListener('click', () => {
      const z = selectedZone(); if (!z) return;
      const next = !z.settings?.shuffle;
      api(`/api/zones/${state.selectedZoneId}/shuffle`, { on: next });
    });
    $('#repeat-btn').addEventListener('click', () => {
      const z = selectedZone(); if (!z) return;
      const cur = z.settings?.loop || 'disabled';
      // Cycle: disabled -> loop -> loop_one -> disabled
      const nextMode = cur === 'disabled' ? 'loop'
                     : cur === 'loop' ? 'loop_one'
                     : 'disabled';
      api(`/api/zones/${state.selectedZoneId}/repeat`, { mode: nextMode });
    });

    // Seek bar
    const seekBar = $('#seek-bar');
    seekBar.addEventListener('mousedown', () => state.seekDragging = true);
    seekBar.addEventListener('touchstart', () => state.seekDragging = true, { passive: true });
    seekBar.addEventListener('input', () => {
      const v = Number(seekBar.value);
      const max = Number(seekBar.max) || 1;
      seekBar.style.setProperty('--val', `${(v / max) * 100}%`);
      $('#time-now').textContent = fmtTime(v);
    });
    const commitSeek = () => {
      if (!state.seekDragging) return;
      state.seekDragging = false;
      const v = Number(seekBar.value);
      if (state.selectedZoneId) api(`/api/zones/${state.selectedZoneId}/seek`, { seconds: v });
    };
    seekBar.addEventListener('change', commitSeek);
    seekBar.addEventListener('mouseup', commitSeek);
    seekBar.addEventListener('touchend', commitSeek);

    // Volume bar
    const volBar = $('#volume-bar');
    volBar.addEventListener('mousedown', () => state.volumeDragging = true);
    volBar.addEventListener('touchstart', () => state.volumeDragging = true, { passive: true });
    volBar.addEventListener('input', () => {
      const v = Number(volBar.value);
      const min = Number(volBar.min) || 0, max = Number(volBar.max) || 100;
      volBar.style.setProperty('--val', `${((v - min) / (max - min)) * 100}%`);
    });
    const commitVol = () => {
      if (!state.volumeDragging) return;
      state.volumeDragging = false;
      const z = selectedZone();
      const out = z?.outputs?.[0];
      if (out) api(`/api/outputs/${out.output_id}/volume`, { value: Number(volBar.value) });
    };
    volBar.addEventListener('change', commitVol);
    volBar.addEventListener('mouseup', commitVol);
    volBar.addEventListener('touchend', commitVol);

    // Zone picker / queue
    $('#zone-picker-btn').addEventListener('click', toggleZonePicker);
    $('#queue-btn').addEventListener('click', toggleQueue);
    $('#queue-close').addEventListener('click', toggleQueue);

    // Setup modal
    $('#discover-btn').addEventListener('click', discoverCores);
    $('#manual-connect').addEventListener('click', () => {
      const host = $('#manual-host').value.trim();
      const port = $('#manual-port').value.trim() || '9100';
      if (!host) { $('#setup-error').textContent = 'Host is required.'; return; }
      connectTo(host, port);
    });

    // Action sheet cancel
    $('#action-sheet-cancel').addEventListener('click', () => $('#action-sheet').classList.add('hidden'));

    // Group button (basic ungrouped — opens sheet of pairs)
    $('#group-btn').addEventListener('click', openGroupSheet);
  }

  function openGroupSheet() {
    // Small sheet that lets you group/ungroup outputs of the current zone.
    const sheet = $('#action-sheet');
    const list = $('#action-sheet-list');
    $('#action-sheet-title').textContent = 'Group / ungroup outputs';
    list.innerHTML = '';

    const z = selectedZone();
    const myOuts = z?.outputs || [];
    if (!myOuts.length) {
      list.appendChild(el('div', { style: 'color: var(--text-muted); padding: 12px;' }, 'No outputs in this zone.'));
    } else if (myOuts.length > 1) {
      list.appendChild(el('button', {
        onclick: async () => { await api('/api/ungroup', { output_ids: myOuts.map(o => o.output_id) }); sheet.classList.add('hidden'); }
      }, 'Ungroup all outputs in this zone'));
    }

    // Find groupable outputs
    const candidates = state.outputs.filter(o => !myOuts.find(x => x.output_id === o.output_id));
    if (candidates.length) list.appendChild(el('div', { class: 'zp-section' }, 'Group with…'));
    candidates.forEach(o => {
      list.appendChild(el('button', {
        onclick: async () => {
          const ids = [...myOuts.map(x => x.output_id), o.output_id];
          await api('/api/group', { output_ids: ids });
          sheet.classList.add('hidden');
        }
      }, o.display_name));
    });
    sheet.classList.remove('hidden');
  }

  // ============== boot ==============
  async function init() {
    bindUI();
    connectWS();
    try {
      const s = await api('/api/status');
      if (!s.connected) showSetupModal();
    } catch {
      showSetupModal();
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
