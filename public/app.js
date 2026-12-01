if (!Object.hasOwn(HTMLElement.prototype, 'popover')) {
  import('https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js').catch(() => {});
}

if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

const state = {
  tracks: [],
  playlists: [],
  folders: [],
  playbackDevices: [],
  settings: {},
  selectedPlaylistId: null,
  pendingAddTrackIds: [],
  selectedTrackIds: new Set(),
  libraryTotal: 0,
  libraryLimit: 200,
  libraryOffset: 0,
  createPlaylistMode: { type: 'empty' },
  confirmAction: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const s = Math.floor(seconds);
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.setAttribute('data-theme', theme);
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
}

function announceScreenReader(text) {
  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(text);
    return;
  }
  const region = $('#sr-announcer');
  if (region) {
    region.textContent = '';
    requestAnimationFrame(() => {
      region.textContent = text;
    });
  }
}

let lastFocusBeforeToast = null;
let toastCounter = 0;

function showToast(message, variant = 'info', durationMs = 4500) {
  // Suppress toast notifications while a modal dialog is open
  if (document.querySelector('dialog:modal')) return;

  const region = $('#toast-region');
  if (!region) return;

  lastFocusBeforeToast = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const toast = document.createElement('div');
  const id = `toast-${++toastCounter}`;
  toast.id = id;
  toast.className = `toast is-${variant}`;
  toast.setAttribute('popover', 'manual');

  const span = document.createElement('span');
  span.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-sm';
  closeBtn.textContent = 'Close';
  closeBtn.setAttribute('popovertarget', id);
  closeBtn.setAttribute('popovertargetaction', 'hide');

  toast.append(span, closeBtn);
  region.appendChild(toast);

  let timer = null;
  const startTimer = () => {
    if (durationMs <= 0) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        toast.hidePopover();
      } catch {
        toast.remove();
      }
    }, durationMs);
  };

  toast.addEventListener('focusin', () => clearTimeout(timer));
  toast.addEventListener('focusout', () => startTimer());
  toast.addEventListener('toggle', (ev) => {
    if (ev.newState === 'closed') {
      clearTimeout(timer);
      const wasFocused = toast.contains(document.activeElement);
      toast.remove();
      if (wasFocused) {
        const nextToastBtn = region.querySelector('.toast button');
        if (nextToastBtn instanceof HTMLElement) {
          nextToastBtn.focus();
        } else if (lastFocusBeforeToast && document.contains(lastFocusBeforeToast)) {
          lastFocusBeforeToast.focus();
        }
      }
    }
  });

  try {
    toast.showPopover();
  } catch {
    toast.classList.add(':popover-open');
  }
  announceScreenReader(message);
  startTimer();
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function switchTab(tabName) {
  for (const btn of $$('.nav-tab')) {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
  for (const panel of $$('.tab-panel')) {
    const active = panel.id === `tab-${tabName}`;
    panel.hidden = !active;
    panel.classList.toggle('is-active', active);
  }
}

function updateScanBanner(scan) {
  const banner = $('#scan-banner');
  if (!scan || !scan.scanning) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  $('#scan-status-text').textContent = scan.currentFile
    ? `Scanning: ${scan.currentFile}`
    : 'Scanning music folders…';
  $('#scan-progress-numbers').textContent = `${scan.processed} / ${scan.total}`;
  const bar = $('#scan-progress-bar');
  bar.max = Math.max(scan.total, 1);
  bar.value = scan.processed;
}

function playTrackPreview(track) {
  const audio = $('#audio-preview');
  const art = $('#player-art');
  const placeholder = $('#player-art-placeholder');

  $('#player-title').textContent = track.title;
  $('#player-subtitle').textContent = `${track.artist} — ${track.album}`;

  if (track.art_hash) {
    art.src = `/art/${encodeURIComponent(track.art_hash)}`;
    art.alt = `${track.album} cover art`;
    art.hidden = false;
    placeholder.hidden = true;
  } else {
    art.hidden = true;
    placeholder.hidden = false;
  }

  audio.src = `/stream/${track.id}`;
  audio.play().catch(() => {});
}

async function loadStatus() {
  const status = await apiFetch('/api/status');
  $('#stat-tracks').textContent = String(status.counts.tracks ?? 0);
  $('#stat-artists').textContent = String(status.counts.artists ?? 0);
  $('#stat-albums').textContent = String(status.counts.albums ?? 0);
  $('#stat-playlists').textContent = String(status.counts.playlists ?? 0);
  $('#stat-folders').textContent = String(status.counts.folders ?? 0);

  updateScanBanner(status.scan);

  const fCheck = $('#check-folders');
  const hasFolders = (status.counts.folders ?? 0) > 0;
  fCheck.className = hasFolders ? 'is-ok' : 'is-warn';
  fCheck.textContent = hasFolders
    ? `${status.counts.folders} music folder(s) configured (${status.counts.tracks} tracks indexed)`
    : 'Add at least one music folder in Folders';

  const ffCheck = $('#check-ffmpeg');
  ffCheck.className = status.ffmpeg?.available ? 'is-ok' : 'is-warn';
  ffCheck.textContent = status.ffmpeg?.available
    ? 'FFmpeg detected (FLAC/OGG/WAV transcoding ready)'
    : 'FFmpeg not found on PATH (only MP3/M4A/AAC native files will stream)';

  const tCheck = $('#check-tunnel');
  const hasHttps = /^https:\/\//i.test(status.settings?.publicBaseUrl || '');
  tCheck.className = hasHttps ? 'is-ok' : 'is-warn';
  tCheck.textContent = hasHttps
    ? `Public HTTPS endpoint set: ${status.settings.publicBaseUrl}/alexa`
    : 'Public HTTPS URL not set yet (needed for Echo devices; Simulator works locally)';

  const sCheck = $('#check-skill');
  sCheck.className = 'is-ok';
  sCheck.textContent = `Invocation name: "${status.settings?.invocationName || 'local tune'}"`;

  $('#setup-port').textContent = String(status.port || 52050);
  $('#setup-endpoint-preview').textContent = hasHttps
    ? `${status.settings.publicBaseUrl}/alexa`
    : 'https://<your-tunnel>/alexa';

  const pb = status.playback;
  const badgeRow = $('#alexa-device-state');
  if (pb && pb.currentTrack) {
    badgeRow.textContent = `Alexa state (${pb.deviceId}): ${pb.status} — ${pb.currentTrack.title} (shuffle: ${pb.shuffle ? 'on' : 'off'}, loop: ${pb.loopMode})`;
  } else {
    badgeRow.textContent = 'Alexa queue: idle';
  }

  state.settings = status.settings || {};
  state.playbackDevices = Array.isArray(status.playbackDevices) ? status.playbackDevices : [];
  renderPlaybackDeviceSelect();
  syncPlaybackOptionButtons();

  applyTheme(status.settings?.theme || 'system');
}

function formatDeviceLabel(device) {
  if (device.deviceId === 'simulator-device') return 'Web Simulator';
  const shortId =
    device.deviceId.length > 22
      ? `Echo (${device.deviceId.slice(-8)})`
      : device.deviceId;
  return device.currentTrack ? `${shortId} — ${device.currentTrack.title}` : shortId;
}

function renderPlaybackDeviceSelect() {
  const sel = $('#playback-device-select');
  if (!sel) return;
  const prev = sel.value || '__all__';
  sel.innerHTML = '';

  const allOpt = document.createElement('option');
  allOpt.value = '__all__';
  allOpt.textContent = 'All Echo Devices & Defaults';
  sel.appendChild(allOpt);

  for (const dev of state.playbackDevices) {
    const opt = document.createElement('option');
    opt.value = dev.deviceId;
    opt.textContent = formatDeviceLabel(dev);
    sel.appendChild(opt);
  }

  const stillExists = Array.from(sel.options).some((o) => o.value === prev);
  sel.value = stillExists ? prev : '__all__';
}

function getSelectedPlaybackOptions() {
  const sel = $('#playback-device-select');
  const target = sel ? sel.value : '__all__';
  if (target && target !== '__all__') {
    const dev = state.playbackDevices.find((d) => d.deviceId === target);
    if (dev) {
      return { deviceId: dev.deviceId, shuffle: Boolean(dev.shuffle), loopMode: dev.loopMode || 'off' };
    }
  }
  return {
    deviceId: '__all__',
    shuffle: state.settings.defaultShuffle === 'true',
    loopMode: state.settings.defaultLoopMode || 'off',
  };
}

function syncPlaybackOptionButtons() {
  const opts = getSelectedPlaybackOptions();
  const shuffleBtn = $('#btn-toggle-shuffle');
  const loopBtn = $('#btn-cycle-loop');
  if (shuffleBtn) {
    shuffleBtn.setAttribute('aria-pressed', opts.shuffle ? 'true' : 'false');
    shuffleBtn.textContent = opts.shuffle ? 'Shuffle: On' : 'Shuffle: Off';
  }
  if (loopBtn) {
    const isLoopOn = opts.loopMode === 'all' || opts.loopMode === 'one';
    loopBtn.setAttribute('aria-pressed', isLoopOn ? 'true' : 'false');
    loopBtn.textContent =
      opts.loopMode === 'all'
        ? 'Loop: Queue'
        : opts.loopMode === 'one'
        ? 'Loop: Track'
        : 'Loop: Off';
  }
}

async function loadFilters() {
  const [artistsRes, albumsRes, genresRes] = await Promise.all([
    apiFetch('/api/artists'),
    apiFetch('/api/albums'),
    apiFetch('/api/genres'),
  ]);

  const fillSelect = (sel, items, getValue, getLabel, defaultLabel) => {
    const current = sel.value;
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = defaultLabel;
    sel.appendChild(def);
    for (const item of items) {
      const opt = document.createElement('option');
      opt.value = getValue(item);
      opt.textContent = getLabel(item);
      sel.appendChild(opt);
    }
    sel.value = current;
  };

  fillSelect($('#filter-artist'), artistsRes.artists, (x) => x.artist, (x) => `${x.artist} (${x.track_count})`, 'All Artists');
  fillSelect($('#filter-album'), albumsRes.albums, (x) => x.album, (x) => `${x.album} (${x.track_count})`, 'All Albums');
  fillSelect($('#filter-genre'), genresRes.genres, (x) => x.genre, (x) => `${x.genre} (${x.track_count})`, 'All Genres');
}

function getCurrentLibraryFilter() {
  return {
    q: $('#filter-q').value.trim(),
    artist: $('#filter-artist').value,
    album: $('#filter-album').value,
    genre: $('#filter-genre').value,
  };
}

function suggestPlaylistName(filter) {
  const parts = [];
  if (filter.artist) parts.push(filter.artist);
  if (filter.album) parts.push(filter.album);
  if (filter.genre) parts.push(filter.genre);
  if (filter.q) parts.push(filter.q);
  return parts.length > 0 ? parts.join(' - ') : 'All Music';
}

function syncSelectAllCheckbox() {
  const selectAll = $('#select-all-visible');
  if (!selectAll) return;
  if (state.tracks.length === 0) {
    selectAll.checked = false;
    selectAll.indeterminate = false;
    selectAll.disabled = true;
    return;
  }
  selectAll.disabled = false;
  let checkedCount = 0;
  for (const t of state.tracks) {
    if (state.selectedTrackIds.has(t.id)) checkedCount++;
  }
  selectAll.checked = checkedCount === state.tracks.length;
  selectAll.indeterminate = checkedCount > 0 && checkedCount < state.tracks.length;
}

function updateSelectionBar() {
  const bar = $('#library-selection-bar');
  const count = state.selectedTrackIds.size;
  if (!bar) return;
  bar.hidden = count === 0;
  $('#selection-count-label').textContent = `${count} track${count === 1 ? '' : 's'} selected`;
  syncSelectAllCheckbox();
}

function updateFilterPlaylistButton() {
  const btn = $('#btn-create-playlist-from-filter');
  if (!btn) return;
  btn.disabled = state.libraryTotal === 0;
  const f = getCurrentLibraryFilter();
  const hasActiveFilter = Boolean(f.q || f.artist || f.album || f.genre);
  btn.textContent = hasActiveFilter
    ? `Create Playlist from ${state.libraryTotal} Matching`
    : 'Create Playlist from Library';
}

function updatePaginationBar() {
  const bar = $('#library-pagination');
  if (!bar) return;
  if (state.libraryTotal <= state.libraryLimit) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const start = state.libraryOffset + 1;
  const end = Math.min(state.libraryOffset + state.tracks.length, state.libraryTotal);
  $('#library-page-info').textContent = `Showing ${start}–${end} of ${state.libraryTotal}`;
  $('#btn-page-prev').disabled = state.libraryOffset <= 0;
  $('#btn-page-next').disabled = state.libraryOffset + state.libraryLimit >= state.libraryTotal;
}

async function loadTracks() {
  const filter = getCurrentLibraryFilter();
  const params = new URLSearchParams();
  if (filter.q) params.set('q', filter.q);
  if (filter.artist) params.set('artist', filter.artist);
  if (filter.album) params.set('album', filter.album);
  if (filter.genre) params.set('genre', filter.genre);
  params.set('limit', String(state.libraryLimit));
  params.set('offset', String(state.libraryOffset));

  const data = await apiFetch(`/api/tracks?${params.toString()}`);
  state.tracks = data.tracks;
  state.libraryTotal = data.total;
  $('#library-total-badge').textContent = `${data.total} track${data.total === 1 ? '' : 's'}`;
  updateFilterPlaylistButton();
  updatePaginationBar();

  const tbody = $('#tracks-tbody');
  tbody.innerHTML = '';
  if (data.tracks.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'empty-cell';
    td.textContent = 'No matching tracks found.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    updateSelectionBar();
    return;
  }

  for (const track of data.tracks) {
    const tr = document.createElement('tr');

    const selectTd = document.createElement('td');
    selectTd.className = 'col-select';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selectedTrackIds.has(track.id);
    cb.setAttribute('aria-label', `Select ${track.title}`);
    cb.addEventListener('change', () => {
      if (cb.checked) state.selectedTrackIds.add(track.id);
      else state.selectedTrackIds.delete(track.id);
      updateSelectionBar();
    });
    selectTd.appendChild(cb);

    const titleTh = document.createElement('th');
    titleTh.scope = 'row';
    titleTh.textContent = track.title;
    titleTh.title = track.title;

    const artistTd = document.createElement('td');
    artistTd.textContent = track.artist;

    const albumTd = document.createElement('td');
    albumTd.textContent = track.album;

    const genreTd = document.createElement('td');
    genreTd.textContent = track.genre || '—';

    const formatTd = document.createElement('td');
    formatTd.textContent = track.codec || 'AUDIO';

    const durTd = document.createElement('td');
    durTd.textContent = formatDuration(track.duration_sec);

    const actionsTd = document.createElement('td');
    const btnGroup = document.createElement('div');
    btnGroup.className = 'button-row';

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'btn btn-sm btn-primary';
    playBtn.textContent = 'Play';
    playBtn.addEventListener('click', () => playTrackPreview(track));

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn btn-sm btn-secondary';
    addBtn.textContent = '+ Playlist';
    addBtn.addEventListener('click', () =>
      openAddToPlaylistDialog([track.id], `${track.title} — ${track.artist}`)
    );

    btnGroup.append(playBtn, addBtn);
    actionsTd.appendChild(btnGroup);
    tr.append(selectTd, titleTh, artistTd, albumTd, genreTd, formatTd, durTd, actionsTd);
    tbody.appendChild(tr);
  }
  updateSelectionBar();
}

async function loadPlaylists() {
  const data = await apiFetch('/api/playlists');
  state.playlists = data.playlists;
  const list = $('#playlists-list');
  list.innerHTML = '';

  if (data.playlists.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No playlists yet. Create one or scan a folder with .m3u files.';
    list.appendChild(li);
    return;
  }

  for (const pl of data.playlists) {
    const li = document.createElement('li');
    li.className = `item-row ${state.selectedPlaylistId === pl.id ? 'is-selected' : ''}`;

    const info = document.createElement('div');
    const nameEl = document.createElement('strong');
    nameEl.textContent = pl.name;
    const metaEl = document.createElement('div');
    metaEl.className = 'muted';
    metaEl.textContent = `${pl.source_type.toUpperCase()} • ${pl.track_count ?? 0} track(s)`;
    info.append(nameEl, metaEl);

    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'btn btn-sm btn-secondary';
    viewBtn.textContent = 'Open';
    viewBtn.addEventListener('click', () => selectPlaylist(pl.id));

    li.append(info, viewBtn);
    list.appendChild(li);
  }
}

async function selectPlaylist(id) {
  state.selectedPlaylistId = id;
  const data = await apiFetch(`/api/playlists/${id}`);
  $('#playlist-detail-title').textContent = `${data.playlist.name} (${data.tracks.length})`;
  $('#btn-delete-playlist').hidden = false;

  const ol = $('#playlist-tracks-list');
  ol.innerHTML = '';
  if (data.tracks.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'This playlist has no tracks.';
    ol.appendChild(li);
  } else {
    for (const track of data.tracks) {
      const li = document.createElement('li');
      li.textContent = `${track.title} — ${track.artist} `;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm btn-secondary';
      btn.textContent = 'Play';
      btn.addEventListener('click', () => playTrackPreview(track));
      li.appendChild(btn);
      ol.appendChild(li);
    }
  }
  await loadPlaylists();
}

async function loadFolders() {
  const data = await apiFetch('/api/folders');
  state.folders = data.folders;
  const list = $('#folders-list');
  list.innerHTML = '';

  if (data.folders.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No watched folders added yet.';
    list.appendChild(li);
    return;
  }

  for (const folder of data.folders) {
    const li = document.createElement('li');
    li.className = 'item-row';

    const info = document.createElement('div');
    const pathEl = document.createElement('strong');
    pathEl.textContent = folder.path;
    const metaEl = document.createElement('div');
    metaEl.className = 'muted';
    metaEl.textContent = `${folder.track_count ?? 0} track(s)`;
    info.append(pathEl, metaEl);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.textContent = 'Remove';
    delBtn.addEventListener('click', () => {
      openConfirmDialog(
        'Remove Watched Folder',
        `Remove "${folder.path}" and its indexed tracks from LocalTune? (Your files on disk will NOT be deleted.)`,
        async () => {
          await apiFetch(`/api/folders/${folder.id}`, { method: 'DELETE' });
          showToast('Folder removed', 'success');
          await refreshAll();
        }
      );
    });

    li.append(info, delBtn);
    list.appendChild(li);
  }
}

async function loadSettings() {
  const { settings } = await apiFetch('/api/settings');
  $('#set-publicBaseUrl').value = settings.publicBaseUrl || '';
  $('#set-invocationName').value = settings.invocationName || 'local tune';
  $('#set-allowedSkillId').value = settings.allowedSkillId || '';
  $('#set-transcodeBitrate').value = settings.transcodeBitrate || '192k';
  $('#set-theme').value = settings.theme || 'system';
  $('#set-verifyAlexaSignature').checked = settings.verifyAlexaSignature === 'true';
  $('#set-autoWatch').checked = settings.autoWatch === 'true';
  applyTheme(settings.theme || 'system');
}

async function loadLogs() {
  const { logs } = await apiFetch('/api/logs?limit=80');
  const list = $('#logs-list');
  list.innerHTML = '';
  for (const entry of logs) {
    const li = document.createElement('li');
    li.className = `log-entry level-${entry.level}`;
    const ts = new Date(entry.created_at).toLocaleTimeString();
    li.textContent = `[${ts}] [${entry.category}] ${entry.message}`;
    list.appendChild(li);
  }
}

function openConfirmDialog(title, message, onConfirm) {
  const dialog = $('#dialog-confirm');
  $('#dialog-confirm-title').textContent = title;
  $('#dialog-confirm-message').textContent = message;
  state.confirmAction = onConfirm;
  dialog.showModal();
}

function openCreatePlaylistDialog(mode, defaultName = '', summaryText = '') {
  state.createPlaylistMode = mode;
  $('#input-playlist-name').value = defaultName;
  const summaryEl = $('#create-playlist-summary');
  if (summaryText) {
    summaryEl.textContent = summaryText;
    summaryEl.hidden = false;
  } else {
    summaryEl.textContent = '';
    summaryEl.hidden = true;
  }
  $('#dialog-create-playlist').showModal();
}

function syncInlinePlaylistInput() {
  const isNew = $('#select-target-playlist').value === '__new__';
  const group = $('#new-playlist-inline-group');
  const input = $('#input-inline-playlist-name');
  group.hidden = !isNew;
  input.required = isNew;
  if (!isNew) input.value = '';
}

function openAddToPlaylistDialog(trackIds, description) {
  const manual = state.playlists.filter((p) => p.source_type === 'manual');
  state.pendingAddTrackIds = [...trackIds];
  $('#add-to-playlist-track-name').textContent = description;

  const sel = $('#select-target-playlist');
  sel.innerHTML = '';
  for (const p of manual) {
    const opt = document.createElement('option');
    opt.value = String(p.id);
    opt.textContent = p.name;
    sel.appendChild(opt);
  }
  const newOpt = document.createElement('option');
  newOpt.value = '__new__';
  newOpt.textContent = '+ Create new playlist…';
  sel.appendChild(newOpt);

  sel.value = manual.length > 0 ? String(manual[0].id) : '__new__';
  $('#input-inline-playlist-name').value = '';
  syncInlinePlaylistInput();
  $('#dialog-add-to-playlist').showModal();
}

async function triggerScan() {
  const res = await apiFetch('/api/scan', { method: 'POST' });
  updateScanBanner(res.scan);
  showToast(res.started ? 'Library scan started' : 'Scan already in progress', 'info');
}

async function refreshAll() {
  await Promise.all([
    loadStatus(),
    loadFilters(),
    loadTracks(),
    loadPlaylists(),
    loadFolders(),
    loadSettings(),
    loadLogs(),
  ]);
}

function setupEventListeners() {
  for (const btn of $$('.nav-tab')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  }
  for (const btn of $$('[data-jump-tab]')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.jumpTab));
  }

  $('#btn-quick-scan').addEventListener('click', () => {
    triggerScan().catch((e) => showToast(e.message, 'error'));
  });
  $('#btn-scan-folders').addEventListener('click', () => {
    triggerScan().catch((e) => showToast(e.message, 'error'));
  });

  // Dashboard Shuffle & Loop controls
  $('#playback-device-select').addEventListener('change', syncPlaybackOptionButtons);

  $('#btn-toggle-shuffle').addEventListener('click', async () => {
    const opts = getSelectedPlaybackOptions();
    const nextShuffle = !opts.shuffle;
    try {
      const res = await apiFetch('/api/playback/options', {
        method: 'PUT',
        body: JSON.stringify({ deviceId: opts.deviceId, shuffle: nextShuffle }),
      });
      state.settings = res.settings || state.settings;
      state.playbackDevices = res.playbackDevices || state.playbackDevices;
      renderPlaybackDeviceSelect();
      syncPlaybackOptionButtons();
      showToast(`Shuffle ${nextShuffle ? 'enabled' : 'disabled'}`, 'success');
      await loadStatus();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#btn-cycle-loop').addEventListener('click', async () => {
    const opts = getSelectedPlaybackOptions();
    const nextLoop =
      opts.loopMode === 'off' ? 'all' : opts.loopMode === 'all' ? 'one' : 'off';
    try {
      const res = await apiFetch('/api/playback/options', {
        method: 'PUT',
        body: JSON.stringify({ deviceId: opts.deviceId, loopMode: nextLoop }),
      });
      state.settings = res.settings || state.settings;
      state.playbackDevices = res.playbackDevices || state.playbackDevices;
      renderPlaybackDeviceSelect();
      syncPlaybackOptionButtons();
      const label =
        nextLoop === 'all' ? 'Loop: Queue' : nextLoop === 'one' ? 'Loop: Track' : 'Loop: Off';
      showToast(label, 'success');
      await loadStatus();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Library filters
  let searchDebounce = null;
  $('#filter-q').addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      state.libraryOffset = 0;
      loadTracks().catch((e) => showToast(e.message, 'error'));
    }, 200);
  });
  for (const selId of ['#filter-artist', '#filter-album', '#filter-genre']) {
    $(selId).addEventListener('change', () => {
      state.libraryOffset = 0;
      loadTracks().catch((e) => showToast(e.message, 'error'));
    });
  }
  $('#btn-clear-filters').addEventListener('click', () => {
    $('#filter-q').value = '';
    $('#filter-artist').value = '';
    $('#filter-album').value = '';
    $('#filter-genre').value = '';
    state.libraryOffset = 0;
    loadTracks().catch((e) => showToast(e.message, 'error'));
  });

  // Library selection & pagination
  $('#select-all-visible').addEventListener('change', (e) => {
    const checked = e.currentTarget.checked;
    for (const t of state.tracks) {
      if (checked) state.selectedTrackIds.add(t.id);
      else state.selectedTrackIds.delete(t.id);
    }
    for (const cb of $$('#tracks-tbody td.col-select input[type="checkbox"]')) {
      cb.checked = checked;
    }
    updateSelectionBar();
  });

  $('#btn-clear-selection').addEventListener('click', () => {
    state.selectedTrackIds.clear();
    for (const cb of $$('#tracks-tbody td.col-select input[type="checkbox"]')) {
      cb.checked = false;
    }
    updateSelectionBar();
  });

  $('#btn-create-playlist-selected').addEventListener('click', () => {
    const count = state.selectedTrackIds.size;
    if (count === 0) return;
    openCreatePlaylistDialog(
      { type: 'selected' },
      '',
      `Saving ${count} selected track${count === 1 ? '' : 's'} into a new playlist.`
    );
  });

  $('#btn-add-selected-to-playlist').addEventListener('click', () => {
    const ids = Array.from(state.selectedTrackIds);
    if (ids.length === 0) return;
    openAddToPlaylistDialog(ids, `${ids.length} selected track${ids.length === 1 ? '' : 's'}`);
  });

  $('#btn-create-playlist-from-filter').addEventListener('click', () => {
    if (state.libraryTotal === 0) return;
    const filter = getCurrentLibraryFilter();
    const suggested = suggestPlaylistName(filter);
    openCreatePlaylistDialog(
      { type: 'filter', filter },
      suggested,
      `Saving all ${state.libraryTotal} matching track${state.libraryTotal === 1 ? '' : 's'} into a new playlist.`
    );
  });

  $('#btn-page-prev').addEventListener('click', () => {
    state.libraryOffset = Math.max(0, state.libraryOffset - state.libraryLimit);
    loadTracks().catch((e) => showToast(e.message, 'error'));
  });

  $('#btn-page-next').addEventListener('click', () => {
    if (state.libraryOffset + state.libraryLimit < state.libraryTotal) {
      state.libraryOffset += state.libraryLimit;
      loadTracks().catch((e) => showToast(e.message, 'error'));
    }
  });

  $('#select-target-playlist').addEventListener('change', syncInlinePlaylistInput);

  // Dialog openers
  $('#btn-open-add-folder').addEventListener('click', () => {
    $('#input-folder-path').value = '';
    $('#dialog-add-folder').showModal();
  });
  $('#btn-open-create-playlist').addEventListener('click', () => {
    openCreatePlaylistDialog({ type: 'empty' }, '', '');
  });
  $('#btn-open-itunes-dialog').addEventListener('click', () => {
    $('#dialog-itunes-import').showModal();
  });

  // Dialog close handlers (always read returnValue and immediately reset to '')
  $('#dialog-add-folder').addEventListener('close', async (e) => {
    const dialog = e.currentTarget;
    const val = dialog.returnValue;
    dialog.returnValue = '';
    if (val !== 'confirm') return;
    const folderPath = $('#input-folder-path').value.trim();
    if (!folderPath) return;
    try {
      await apiFetch('/api/folders', {
        method: 'POST',
        body: JSON.stringify({ path: folderPath }),
      });
      showToast('Folder added. Starting scan…', 'success');
      await loadFolders();
      await triggerScan();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#dialog-create-playlist').addEventListener('close', async (e) => {
    const dialog = e.currentTarget;
    const val = dialog.returnValue;
    dialog.returnValue = '';
    const mode = state.createPlaylistMode;
    state.createPlaylistMode = { type: 'empty' };
    if (val !== 'confirm') return;
    const name = $('#input-playlist-name').value.trim();
    if (!name) return;

    const payload = { name };
    if (mode.type === 'selected') {
      payload.trackIds = Array.from(state.selectedTrackIds);
    } else if (mode.type === 'filter') {
      payload.filter = mode.filter;
    } else {
      payload.trackIds = [];
    }

    try {
      const res = await apiFetch('/api/playlists', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const count = res.playlist?.track_count ?? 0;
      if (mode.type === 'selected') {
        state.selectedTrackIds.clear();
        for (const cb of $$('#tracks-tbody td.col-select input[type="checkbox"]')) {
          cb.checked = false;
        }
        updateSelectionBar();
      }
      showToast(`Created playlist "${name}" (${count} track${count === 1 ? '' : 's'})`, 'success');
      await loadPlaylists();
      await loadStatus();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#dialog-itunes-import').addEventListener('close', async (e) => {
    const dialog = e.currentTarget;
    const val = dialog.returnValue;
    dialog.returnValue = '';
    if (val !== 'confirm') return;
    const xmlPath = $('#input-itunes-path').value.trim();
    if (!xmlPath) return;
    try {
      const res = await apiFetch('/api/playlists/import-itunes', {
        method: 'POST',
        body: JSON.stringify({ xmlPath }),
      });
      showToast(`Imported ${res.imported} playlist(s) from iTunes XML`, 'success');
      await loadPlaylists();
      await loadStatus();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#dialog-add-to-playlist').addEventListener('close', async (e) => {
    const dialog = e.currentTarget;
    const val = dialog.returnValue;
    dialog.returnValue = '';
    const trackIds = state.pendingAddTrackIds;
    state.pendingAddTrackIds = [];
    if (val !== 'confirm' || trackIds.length === 0) return;

    const targetVal = $('#select-target-playlist').value;
    try {
      if (targetVal === '__new__') {
        const newName = $('#input-inline-playlist-name').value.trim();
        if (!newName) return;
        await apiFetch('/api/playlists', {
          method: 'POST',
          body: JSON.stringify({ name: newName, trackIds }),
        });
        showToast(
          `Created "${newName}" with ${trackIds.length} track${trackIds.length === 1 ? '' : 's'}`,
          'success'
        );
      } else {
        const playlistId = Number(targetVal);
        if (!playlistId) return;
        await apiFetch(`/api/playlists/${playlistId}`, {
          method: 'PUT',
          body: JSON.stringify({ addTrackIds: trackIds }),
        });
        showToast(
          `Added ${trackIds.length} track${trackIds.length === 1 ? '' : 's'} to playlist`,
          'success'
        );
      }
      await loadPlaylists();
      await loadStatus();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#dialog-confirm').addEventListener('close', async (e) => {
    const dialog = e.currentTarget;
    const val = dialog.returnValue;
    dialog.returnValue = '';
    const action = state.confirmAction;
    state.confirmAction = null;
    if (val === 'confirm' && action) {
      try {
        await action();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  $('#btn-delete-playlist').addEventListener('click', () => {
    const id = state.selectedPlaylistId;
    if (!id) return;
    openConfirmDialog('Delete Playlist', 'Are you sure you want to delete this playlist?', async () => {
      await apiFetch(`/api/playlists/${id}`, { method: 'DELETE' });
      state.selectedPlaylistId = null;
      $('#btn-delete-playlist').hidden = true;
      $('#playlist-detail-title').textContent = 'Select a playlist';
      $('#playlist-tracks-list').innerHTML = '';
      showToast('Playlist deleted', 'success');
      await loadPlaylists();
      await loadStatus();
    });
  });

  // Alexa Simulator
  const runSimulation = async (utterance) => {
    const data = await apiFetch('/api/alexa/simulate', {
      method: 'POST',
      body: JSON.stringify({ utterance }),
    });
    $('#sim-result').hidden = false;
    $('#sim-speech').textContent = data.speech || '(silent directive)';
    $('#sim-directive').textContent = data.directiveType || 'None';
    $('#sim-json').textContent = JSON.stringify(data.alexaResponse, null, 2);

    if (data.audioUrl) {
      const audio = $('#audio-preview');
      audio.src = data.audioUrl;
      audio.play().catch(() => {});
      if (data.metadata?.title) {
        $('#player-title').textContent = data.metadata.title;
        $('#player-subtitle').textContent = data.metadata.subtitle || '';
      }
    } else if (data.directiveType === 'AudioPlayer.Stop') {
      $('#audio-preview').pause();
    }
    await loadStatus();
  };

  $('#simulator-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const utt = $('#sim-utterance').value.trim();
    if (!utt) return;
    runSimulation(utt).catch((err) => showToast(err.message, 'error'));
  });

  for (const chip of $$('[data-sim]')) {
    chip.addEventListener('click', () => {
      const utt = chip.dataset.sim;
      $('#sim-utterance').value = utt;
      runSimulation(utt).catch((err) => showToast(err.message, 'error'));
    });
  }

  $('#btn-copy-model').addEventListener('click', async () => {
    try {
      const model = await apiFetch('/api/alexa/interaction-model');
      await navigator.clipboard.writeText(JSON.stringify(model, null, 2));
      showToast('Interaction Model JSON copied to clipboard', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#btn-download-model').addEventListener('click', async () => {
    try {
      const model = await apiFetch('/api/alexa/interaction-model');
      const blob = new Blob([JSON.stringify(model, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'interactionModel.json';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Settings
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          publicBaseUrl: $('#set-publicBaseUrl').value.trim(),
          invocationName: $('#set-invocationName').value.trim(),
          allowedSkillId: $('#set-allowedSkillId').value.trim(),
          transcodeBitrate: $('#set-transcodeBitrate').value,
          theme: $('#set-theme').value,
          verifyAlexaSignature: $('#set-verifyAlexaSignature').checked ? 'true' : 'false',
          autoWatch: $('#set-autoWatch').checked ? 'true' : 'false',
        }),
      });
      showToast('Settings saved', 'success');
      await loadStatus();
      await loadSettings();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#btn-refresh-logs').addEventListener('click', () => {
    loadLogs().catch((e) => showToast(e.message, 'error'));
  });
}

function setupSse() {
  const es = new EventSource('/api/events');
  es.addEventListener('scan:start', (e) => updateScanBanner(JSON.parse(e.data)));
  es.addEventListener('scan:progress', (e) => updateScanBanner(JSON.parse(e.data)));
  es.addEventListener('scan:complete', (e) => {
    const scan = JSON.parse(e.data);
    updateScanBanner(scan);
    showToast(
      `Scan complete: ${scan.added} added, ${scan.updated} updated, ${scan.removed} removed`,
      'success'
    );
    void refreshAll();
  });
  es.addEventListener('playback:update', () => void loadStatus());
  es.addEventListener('library:updated', () => void refreshAll());
  es.addEventListener('log', () => void loadLogs());
}

setupEventListeners();
setupSse();
refreshAll().catch((err) => showToast(err.message, 'error'));
