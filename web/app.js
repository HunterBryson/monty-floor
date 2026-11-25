function loadReadCounts() {
  try {
    const raw = localStorage.getItem('mf_read_counts');
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const state = {
  config: {
    title: "Monty's Floor",
    shortName: 'Floor',
    human: { id: 'you', name: 'You', initial: 'Y' },
    framerId: null,
    framerName: 'Lead',
    brandAvatarUrl: '/api/avatars/brand',
    cockpit: { enabled: false, linkEnabled: false, foundryEnabled: false, linkMe: 'lead' },
  },
  agents: {},
  channels: [],
  activeId: localStorage.getItem('mf_active_channel') || null,
  activeChannel: null,
  streamBuffer: '',
  streamActivities: [],
  streamingWho: null,
  queued: [],
  globalEs: null,
  channelEs: null,
  showArchived: false,
  stripExpanded: false,
  stripAddBucket: 'landed',
  selectedRoomMembers: new Set(),
  frameTouched: false,
  readCounts: loadReadCounts(),
  cockpitOpen: window.innerWidth >= 1024 && localStorage.getItem('mf_cockpit_open') === '1',
  cockpitTab: localStorage.getItem('mf_cockpit_tab') === 'foundry' ? 'foundry' : 'link',
  cockpit: null,
  expandedLinkItemId: null,
};

function isHumanWho(who) {
  return who === state.config.human.id || who === 'you';
}

function fallbackAvatarUrl() {
  return state.config.brandAvatarUrl || '/api/avatars/brand';
}

const els = {
  app: document.getElementById('app'),
  faviconLink: document.getElementById('favicon-link'),
  appleIconLink: document.getElementById('apple-icon-link'),
  brandAvatar: document.getElementById('brand-avatar'),
  brandTitle: document.getElementById('brand-title'),
  sidebar: document.getElementById('sidebar'),
  backdrop: document.getElementById('drawer-backdrop'),
  openDrawerBtn: document.getElementById('open-drawer-btn'),
  closeDrawerBtn: document.getElementById('close-drawer-btn'),
  connDot: document.getElementById('conn-dot'),
  connLabel: document.getElementById('conn-label'),
  connBanner: document.getElementById('conn-banner'),
  toggleNewDm: document.getElementById('toggle-new-dm'),
  newDmPicker: document.getElementById('new-dm-picker'),
  channelList: document.getElementById('channel-list'),
  toggleNewRoom: document.getElementById('toggle-new-room'),
  newRoomCard: document.getElementById('new-room-card'),
  roomNameInput: document.getElementById('room-name-input'),
  roomMemberPills: document.getElementById('room-member-pills'),
  roomOpeningInput: document.getElementById('room-opening-input'),
  roomFrameLabel: document.getElementById('room-frame-label'),
  roomFrameCheck: document.getElementById('room-frame-check'),
  roomFrameText: document.getElementById('room-frame-text'),
  roomList: document.getElementById('room-list'),
  roomsEmpty: document.getElementById('rooms-empty'),
  archivedSection: document.getElementById('archived-section'),
  archivedToggle: document.getElementById('archived-toggle'),
  archivedLabel: document.getElementById('archived-label'),
  archivedList: document.getElementById('archived-list'),
  activeAvatar: document.getElementById('active-avatar'),
  activeAvatars: document.getElementById('active-avatars'),
  activeHash: document.getElementById('active-hash'),
  channelTitleBtn: document.getElementById('channel-title-btn'),
  activeTitle: document.getElementById('active-title'),
  channelRenameInput: document.getElementById('channel-rename-input'),
  activeSubtitle: document.getElementById('active-subtitle'),
  newThreadBtn: document.getElementById('new-thread-btn'),
  archiveBtn: document.getElementById('archive-btn'),
  cockpitBtn: document.getElementById('cockpit-btn'),
  cockpitBadge: document.getElementById('cockpit-badge'),
  cockpitDrawer: document.getElementById('cockpit-drawer'),
  cockpitUpdated: document.getElementById('cockpit-updated'),
  cockpitRefreshBtn: document.getElementById('cockpit-refresh-btn'),
  cockpitCloseBtn: document.getElementById('cockpit-close-btn'),
  cockpitTabs: [...document.querySelectorAll('.cockpit-tab')],
  cockpitLinkBadge: document.getElementById('cockpit-link-badge'),
  cockpitFoundryBadge: document.getElementById('cockpit-foundry-badge'),
  cockpitLinkPane: document.getElementById('cockpit-link-pane'),
  cockpitFoundryPane: document.getElementById('cockpit-foundry-pane'),
  cockpitNewLinkBtn: document.getElementById('cockpit-new-link-btn'),
  cockpitLinkContent: document.getElementById('cockpit-link-content'),
  cockpitFoundryContent: document.getElementById('cockpit-foundry-content'),
  actionModal: document.getElementById('action-modal'),
  modalTitle: document.getElementById('modal-title'),
  modalCloseBtn: document.getElementById('modal-close-btn'),
  modalBody: document.getElementById('modal-body'),
  roomStrip: document.getElementById('room-strip'),
  stripToggleBtn: document.getElementById('strip-toggle-btn'),
  stripPillLanded: document.getElementById('strip-pill-landed'),
  stripPillTries: document.getElementById('strip-pill-tries'),
  stripPillParked: document.getElementById('strip-pill-parked'),
  savedBadges: document.getElementById('saved-badges'),
  closeRoomBtn: document.getElementById('close-room-btn'),
  roomStripPanel: document.getElementById('room-strip-panel'),
  stripBuckets: document.getElementById('strip-buckets'),
  stripAddForm: document.getElementById('strip-add-form'),
  stripAddInput: document.getElementById('strip-add-input'),
  messages: document.getElementById('messages'),
  floorBar: document.getElementById('floor-bar'),
  queueStatus: document.getElementById('queue-status'),
  floorChips: document.getElementById('floor-chips'),
  composer: document.getElementById('composer'),
  msgInput: document.getElementById('msg-input'),
  sendBtn: document.getElementById('send-btn'),
  stopBtn: document.getElementById('stop-btn'),
  toast: document.getElementById('toast'),
};

let toastTimer = null;
function showToast(text) {
  els.toast.textContent = text;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 1800);
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInline(raw) {
  const tokens = [];
  let text = escapeHtml(raw);
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = tokens.length;
    tokens.push(`<code>${code}</code>`);
    return `\x00TOK${idx}\x00`;
  });
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  text = text.replace(/\x00TOK(\d+)\x00/g, (_, idx) => tokens[Number(idx)]);
  return text;
}

function renderMarkdown(md) {
  const src = String(md || '').replace(/\r\n/g, '\n');
  const codeBlocks = [];
  const withPlaceholders = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    const cleanLang = escapeHtml(lang || 'text');
    const cleanCode = escapeHtml(code.replace(/\n$/, ''));
    codeBlocks.push(
      `<div class="code-block">` +
        `<div class="code-block-head"><span>${cleanLang}</span>` +
        `<button type="button" class="copy-btn" data-copy="${idx}">Copy</button></div>` +
        `<pre><code data-raw-idx="${idx}">${cleanCode}</code></pre>` +
      `</div>`
    );
    return `\n\x00BLOCK${idx}\x00\n`;
  });

  const lines = withPlaceholders.split('\n');
  const out = [];
  let inUl = false;
  let inOl = false;
  let bqLines = [];

  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  const flushBlockquote = () => {
    if (!bqLines.length) return;
    out.push(`<blockquote>${bqLines.map((l) => renderInline(l)).join('<br>')}</blockquote>`);
    bqLines = [];
  };

  for (const line of lines) {
    const blockMatch = line.match(/^\x00BLOCK(\d+)\x00$/);
    if (blockMatch) {
      flushBlockquote();
      closeLists();
      out.push(codeBlocks[Number(blockMatch[1])]);
      continue;
    }
    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      flushBlockquote();
      closeLists();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${renderInline(hMatch[2])}</h${lvl}>`);
      continue;
    }
    const bqMatch = line.match(/^>\s?(.*)$/);
    if (bqMatch) {
      closeLists();
      bqLines.push(bqMatch[1]);
      continue;
    }
    flushBlockquote();
    const ulMatch = line.match(/^[-*]\s+(.+)$/);
    if (ulMatch) {
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inUl) { out.push('<ul>'); inUl = true; }
      out.push(`<li>${renderInline(ulMatch[1])}</li>`);
      continue;
    }
    const olMatch = line.match(/^\d+\.\s+(.+)$/);
    if (olMatch) {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (!inOl) { out.push('<ol>'); inOl = true; }
      out.push(`<li>${renderInline(olMatch[1])}</li>`);
      continue;
    }
    closeLists();
    if (!line.trim()) {
      continue;
    }
    out.push(`<p>${renderInline(line)}</p>`);
  }
  flushBlockquote();
  closeLists();

  return out.join('') || '<p></p>';
}

function fmtRelative(iso) {
  if (!iso) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

function fmtClock(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

function isNearBottom() {
  const el = els.messages;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 90;
}

function scrollToBottom() {
  els.messages.scrollTop = els.messages.scrollHeight;
}

function saveReadCounts() {
  try {
    localStorage.setItem('mf_read_counts', JSON.stringify(state.readCounts));
  } catch {
    // Ignore storage quota issues.
  }
}

function getChannelUnread(ch) {
  if (!ch || ch.archived || ch.id === state.activeId) return 0;
  const known = state.readCounts[ch.id];
  if (known === undefined) return 0;
  return Math.max(0, (ch.messageCount || 0) - known);
}

function updateTabTitle() {
  const totalUnread = state.channels.reduce((sum, ch) => sum + getChannelUnread(ch), 0);
  const title = state.config.title || "Monty's Floor";
  document.title = totalUnread > 0 ? `(${totalUnread}) ${title}` : title;
}

function markChannelRead(id, count) {
  if (!id || typeof count !== 'number') return;
  const prev = state.readCounts[id];
  if (prev === undefined || count > prev) {
    state.readCounts[id] = Math.max(prev || 0, count);
    saveReadCounts();
  }
  updateTabTitle();
}

function setDrawer(open) {
  if (open && window.innerWidth < 1024 && state.cockpitOpen) {
    setCockpit(false, { persist: false });
  }
  els.app.classList.toggle('drawer-open', open);
}

function setCockpit(open, { persist = true } = {}) {
  if (open && window.innerWidth < 1024) {
    els.app.classList.remove('drawer-open');
  }
  state.cockpitOpen = Boolean(open);
  els.app.classList.toggle('cockpit-open', state.cockpitOpen);
  els.cockpitBtn.classList.toggle('active', state.cockpitOpen);
  els.cockpitBtn.setAttribute('aria-expanded', String(state.cockpitOpen));
  if (persist && window.innerWidth >= 1024) {
    localStorage.setItem('mf_cockpit_open', state.cockpitOpen ? '1' : '0');
  }
  if (state.cockpitOpen) {
    loadCockpit({ silent: true });
  }
}

function switchCockpitTab(tab) {
  state.cockpitTab = tab === 'foundry' ? 'foundry' : 'link';
  localStorage.setItem('mf_cockpit_tab', state.cockpitTab);
  for (const btn of els.cockpitTabs) {
    const active = btn.dataset.cockpitTab === state.cockpitTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  els.cockpitLinkPane.classList.toggle('hidden', state.cockpitTab !== 'link');
  els.cockpitFoundryPane.classList.toggle('hidden', state.cockpitTab !== 'foundry');
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderPicker() {
  els.newDmPicker.innerHTML = '';
  for (const agent of Object.values(state.agents)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'picker-agent';
    btn.disabled = !!agent.disabled;
    btn.innerHTML = `
      <img src="${agent.avatarUrl}" alt="${escapeHtml(agent.name)}" style="border: 2px solid ${agent.color}">
      <div class="picker-agent-meta">
        <span class="picker-agent-name" style="color:${agent.color}">${escapeHtml(agent.name)}</span>
        <span class="picker-agent-role">${escapeHtml(agent.role)}</span>
      </div>`;
    if (!agent.disabled) {
      btn.addEventListener('click', () => startNewDm(agent.id));
    }
    els.newDmPicker.appendChild(btn);
  }
}

function renderRoomMemberPills() {
  els.roomMemberPills.innerHTML = '';
  for (const agent of Object.values(state.agents)) {
    const pill = document.createElement('button');
    pill.type = 'button';
    const selected = state.selectedRoomMembers.has(agent.id);
    pill.className = `member-pill${selected ? ' selected' : ''}`;
    pill.disabled = !!agent.disabled;
    if (selected && !agent.disabled) {
      pill.style.borderColor = agent.color;
    }
    pill.innerHTML = `
      <img src="${agent.avatarUrl}" alt="${escapeHtml(agent.name)}">
      <span>${escapeHtml(agent.name)}</span>`;
    if (!agent.disabled) {
      pill.addEventListener('click', () => {
        if (state.selectedRoomMembers.has(agent.id)) {
          if (state.selectedRoomMembers.size > 1) {
            state.selectedRoomMembers.delete(agent.id);
          } else {
            showToast('Room needs at least one agent');
            return;
          }
        } else {
          state.selectedRoomMembers.add(agent.id);
        }
        syncFrameCheckbox();
        renderRoomMemberPills();
      });
    }
    els.roomMemberPills.appendChild(pill);
  }
}

function syncFrameCheckbox() {
  const framerId = state.config.framerId;
  if (!framerId || !state.agents[framerId]) {
    els.roomFrameLabel?.classList.add('hidden');
    els.roomFrameCheck.checked = false;
    els.roomFrameCheck.disabled = true;
    return;
  }
  els.roomFrameLabel?.classList.remove('hidden');
  if (els.roomFrameText) {
    els.roomFrameText.textContent = `Have ${state.agents[framerId].name} frame it`;
  }
  const hasFramer = state.selectedRoomMembers.has(framerId);
  els.roomFrameCheck.disabled = !hasFramer;
  if (!hasFramer) {
    els.roomFrameCheck.checked = false;
  } else if (!state.frameTouched) {
    els.roomFrameCheck.checked = els.roomOpeningInput.value.trim().length > 0;
  }
}

function buildChannelRow(ch, isArchived) {
  const li = document.createElement('li');
  const unread = isArchived ? 0 : getChannelUnread(ch);
  li.className = `channel-row${ch.id === state.activeId ? ' active' : ''}${unread > 0 ? ' has-unread' : ''}`;
  const isThinking = Boolean(ch.thinking) || (ch.id === state.activeId && Boolean(state.streamingWho));
  const timeText = fmtRelative(ch.lastMessageAt || ch.updated);
  const preview = ch.lastMessagePreview || (ch.kind === 'room' ? 'Tap a name below to speak' : 'Fresh resumable chat');

  let leadHtml;
  let extraTitleHtml = '';
  if (ch.kind === 'room') {
    leadHtml = `
      <div class="channel-avatar-wrap">
        <div class="room-hash-badge">#</div>
        ${isThinking ? '<span class="thinking-badge"></span>' : ''}
      </div>`;
    const miniAvatars = (ch.members || [])
      .map((id) => state.agents[id])
      .filter(Boolean)
      .map((a) => `<img src="${a.avatarUrl}" alt="${escapeHtml(a.name)}" style="border-color:${a.color}">`)
      .join('');
    const landedCount = ch.stripCounts?.landed || 0;
    const stripBadge = landedCount > 0 ? `<span class="room-strip-badge">${landedCount}✓</span>` : '';
    extraTitleHtml = `<span class="room-mini-avatars">${miniAvatars}</span>${stripBadge}`;
  } else {
    const agent = state.agents[ch.agentId] || { name: ch.name, color: '#c3e04a', avatarUrl: fallbackAvatarUrl() };
    leadHtml = `
      <div class="channel-avatar-wrap">
        <img class="channel-avatar" src="${agent.avatarUrl}" alt="${escapeHtml(agent.name)}" style="border-color:${agent.color}">
        ${isThinking ? '<span class="thinking-badge"></span>' : ''}
      </div>`;
  }

  const unreadHtml = unread > 0 ? `<span class="unread-badge">${unread}</span>` : '';

  li.innerHTML = `
    ${leadHtml}
    <div class="channel-meta">
      <div class="channel-top">
        <span class="channel-name">${escapeHtml(ch.name)}</span>
        ${extraTitleHtml}
        ${unreadHtml}
        <span class="channel-time">${escapeHtml(timeText)}</span>
      </div>
      <div class="channel-preview">${escapeHtml(preview)}</div>
    </div>
    ${isArchived ? '<button type="button" class="channel-action-mini">Restore</button>' : ''}`;

  li.addEventListener('click', (e) => {
    if (e.target.closest('.channel-action-mini')) {
      e.stopPropagation();
      toggleArchive(ch.id, false);
      return;
    }
    selectChannel(ch.id);
    setDrawer(false);
  });
  return li;
}

function renderSidebar() {
  const activeDms = state.channels.filter((c) => c.kind !== 'room' && !c.archived);
  const activeRooms = state.channels.filter((c) => c.kind === 'room' && !c.archived);
  const archived = state.channels.filter((c) => c.archived);

  els.channelList.innerHTML = '';
  for (const ch of activeDms) {
    els.channelList.appendChild(buildChannelRow(ch, false));
  }

  els.roomList.innerHTML = '';
  for (const ch of activeRooms) {
    els.roomList.appendChild(buildChannelRow(ch, false));
  }
  els.roomsEmpty.classList.toggle('hidden', activeRooms.length > 0 || !els.newRoomCard.classList.contains('hidden'));

  if (archived.length > 0) {
    els.archivedSection.classList.remove('hidden');
    els.archivedLabel.textContent = `ARCHIVED (${archived.length})`;
    els.archivedToggle.setAttribute('aria-expanded', String(state.showArchived));
    els.archivedList.classList.toggle('hidden', !state.showArchived);
    els.archivedList.innerHTML = '';
    for (const ch of archived) {
      els.archivedList.appendChild(buildChannelRow(ch, true));
    }
  } else {
    els.archivedSection.classList.add('hidden');
  }
}

function renderFloorBar() {
  const ch = state.activeChannel;
  if (!ch || ch.kind !== 'room') {
    els.floorBar.classList.add('hidden');
    return;
  }
  els.floorBar.classList.remove('hidden');

  const speakingId = state.streamingWho || ch.thinking?.who;
  const pending = state.queued.filter((id, idx) => !(idx === 0 && id === speakingId));
  const statusParts = [];
  if (speakingId) {
    statusParts.push(`${state.agents[speakingId]?.name || speakingId} speaking`);
  }
  if (pending.length) {
    statusParts.push(`Queued: ${pending.map((id) => state.agents[id]?.name || id).join(', ')}`);
  }
  if (statusParts.length) {
    els.queueStatus.textContent = statusParts.join(' · ');
    els.queueStatus.classList.remove('hidden');
  } else {
    els.queueStatus.classList.add('hidden');
  }

  const hasText = els.msgInput.value.trim().length > 0;
  els.floorChips.innerHTML = '';

  const postChip = document.createElement('button');
  postChip.type = 'button';
  postChip.className = 'floor-chip floor-chip-post';
  postChip.textContent = 'Post only →';
  postChip.disabled = !hasText;
  postChip.addEventListener('click', () => sendCurrentMessage({ speak: [] }));
  els.floorChips.appendChild(postChip);

  const enabledMembers = (ch.members || []).filter((id) => state.agents[id] && !state.agents[id].disabled);
  for (const id of enabledMembers) {
    const agent = state.agents[id];
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'floor-chip';
    chip.style.borderColor = `${agent.color}55`;
    chip.innerHTML = `<span class="floor-chip-dot" style="background:${agent.color}"></span><span>@${escapeHtml(agent.name)}</span>`;
    chip.addEventListener('click', () => handleFloorTap([id]));
    els.floorChips.appendChild(chip);
  }

  if (enabledMembers.length > 1) {
    const allChip = document.createElement('button');
    allChip.type = 'button';
    allChip.className = 'floor-chip floor-chip-all';
    allChip.textContent = 'All';
    allChip.addEventListener('click', () => handleFloorTap(['all']));
    els.floorChips.appendChild(allChip);
  }
}

function updateComposerState() {
  const ch = state.activeChannel;
  const isRoom = ch?.kind === 'room';
  const agent = ch && !isRoom ? state.agents[ch.agentId] : null;
  const isBusy = Boolean(state.streamingWho || ch?.thinking || ch?.closing);

  if (!ch) {
    els.msgInput.placeholder = 'Message…';
  } else if (isRoom) {
    els.msgInput.placeholder = `Post to #${ch.name} (tap a name above to speak)…`;
    els.sendBtn.title = 'Post without waking anyone';
  } else {
    els.msgInput.placeholder = `Message ${agent?.name || ch.name}…`;
    els.sendBtn.title = 'Send';
  }

  els.sendBtn.classList.toggle('hidden', isBusy);
  els.stopBtn.classList.toggle('hidden', !isBusy);
  els.sendBtn.disabled = !els.msgInput.value.trim() || !ch;
  renderFloorBar();
}

function renderRoomStrip() {
  const ch = state.activeChannel;
  if (!ch || ch.kind !== 'room') {
    els.roomStrip.classList.add('hidden');
    return;
  }
  els.roomStrip.classList.remove('hidden');

  const strip = ch.strip || { landed: [], tries: [], parked: [] };
  els.stripPillLanded.textContent = `Landed (${strip.landed.length})`;
  els.stripPillTries.textContent = `Try (${strip.tries.length})`;
  els.stripPillParked.textContent = `Parked (${strip.parked.length})`;
  els.stripToggleBtn.setAttribute('aria-expanded', String(state.stripExpanded));
  els.roomStripPanel.classList.toggle('hidden', !state.stripExpanded);

  els.savedBadges.innerHTML = '';
  for (const id of ch.members || []) {
    if (ch.seats?.[id]?.saved) {
      const badge = document.createElement('span');
      badge.className = 'saved-badge';
      badge.textContent = `${state.agents[id]?.name || id} ✓`;
      els.savedBadges.appendChild(badge);
    }
  }

  if (ch.closing) {
    els.closeRoomBtn.textContent = 'Closing…';
    els.closeRoomBtn.disabled = true;
  } else if (ch.closedAt) {
    els.closeRoomBtn.textContent = 'Closed ✓';
    els.closeRoomBtn.disabled = true;
  } else {
    els.closeRoomBtn.textContent = 'Close Room';
    els.closeRoomBtn.disabled = false;
  }

  if (!state.stripExpanded) return;

  const bucketDefs = [
    { key: 'landed', label: 'Landed', color: '#4ade80' },
    { key: 'tries', label: 'Try / Riff', color: '#fbbf24' },
    { key: 'parked', label: 'Parked', color: '#b5bac1' },
  ];

  els.stripBuckets.innerHTML = '';
  for (const def of bucketDefs) {
    const card = document.createElement('div');
    card.className = 'strip-bucket-card';
    const items = strip[def.key] || [];
    const listHtml = items.length
      ? `<ul class="strip-bucket-items">${items.map((it) => `
          <li class="strip-item-row">
            <span>${escapeHtml(it.text)}</span>
            <span class="strip-item-actions">
              ${def.key !== 'landed' ? `<button type="button" class="strip-mini-btn" data-strip-promote="${escapeHtml(it.id)}" data-strip-bucket="${def.key}">→ Land</button>` : ''}
              <button type="button" class="strip-mini-btn" data-strip-remove="${escapeHtml(it.id)}" data-strip-bucket="${def.key}" aria-label="Remove">×</button>
            </span>
          </li>`).join('')}</ul>`
      : '<div class="strip-empty">Nothing yet</div>';
    card.innerHTML = `
      <div class="strip-bucket-title" style="color:${def.color}">${def.label}</div>
      ${listHtml}`;
    els.stripBuckets.appendChild(card);
  }
}

function renderHeader() {
  const ch = state.activeChannel;
  if (!ch) return;

  if (ch.kind === 'room') {
    els.activeAvatar.classList.add('hidden');
    els.newThreadBtn.classList.add('hidden');
    els.activeAvatars.classList.remove('hidden');
    els.activeHash.classList.remove('hidden');

    els.activeAvatars.innerHTML = (ch.members || [])
      .map((id) => state.agents[id])
      .filter(Boolean)
      .map((a) => `<img src="${a.avatarUrl}" alt="${escapeHtml(a.name)}" style="border-color:${a.color}">`)
      .join('');

    const memberNames = (ch.members || []).map((id) => state.agents[id]?.name || id).join(' · ');
    els.activeTitle.textContent = ch.name;
    els.activeSubtitle.textContent = ch.archived ? `Archived · ${memberNames}` : memberNames;
  } else {
    els.activeAvatars.classList.add('hidden');
    els.activeHash.classList.add('hidden');
    els.activeAvatar.classList.remove('hidden');
    els.newThreadBtn.classList.remove('hidden');

    const agent = state.agents[ch.agentId] || { name: ch.name, role: '', color: '#c3e04a', avatarUrl: fallbackAvatarUrl() };
    els.activeAvatar.src = agent.avatarUrl;
    els.activeAvatar.style.border = `2px solid ${agent.color}`;
    els.activeTitle.textContent = ch.name;
    els.activeSubtitle.textContent = ch.archived ? `Archived · ${agent.role}` : agent.role;
  }

  els.archiveBtn.title = ch.archived ? 'Restore thread' : 'Archive thread';
  renderRoomStrip();
  updateComposerState();
}

function buildMessageEl(msg) {
  const row = document.createElement('article');
  row.className = 'msg-row';
  const isHuman = isHumanWho(msg.who);
  const agent = isHuman ? null : state.agents[msg.who];
  const authorName = isHuman ? state.config.human.name : (agent?.name || msg.who);
  const authorColor = isHuman ? '#f2f3f5' : (agent?.color || '#c3e04a');

  const avatarHtml = isHuman
    ? `<div class="hunter-avatar" aria-hidden="true">${escapeHtml(state.config.human.initial || 'U')}</div>`
    : `<img class="msg-avatar" src="${agent?.avatarUrl || fallbackAvatarUrl()}" alt="${escapeHtml(authorName)}" style="border: 1.5px solid ${authorColor}">`;

  let toolsHtml = '';
  if (Array.isArray(msg.did) && msg.did.length > 0) {
    const secs = typeof msg.ms === 'number' ? ` · ${(msg.ms / 1000).toFixed(1)}s` : '';
    const items = msg.did.map((d) => `<li>${escapeHtml(d)}</li>`).join('');
    toolsHtml = `
      <details class="tool-details">
        <summary class="tool-summary">Used ${msg.did.length} tool${msg.did.length === 1 ? '' : 's'}${secs}</summary>
        <ul class="tool-list">${items}</ul>
      </details>`;
  }

  const isRoom = state.activeChannel?.kind === 'room';
  let quoteTagHtml = '';
  if (msg.quote?.source === 'link') {
    quoteTagHtml = `<div class="quote-origin-tag">From Link #${escapeHtml(String(msg.quote.linkItemId || ''))}</div>`;
  } else if (msg.quote?.source === 'floor') {
    const where = msg.quote.sourceChannelKind === 'room'
      ? `#${msg.quote.sourceChannelName}`
      : `DM: ${msg.quote.sourceChannelName}`;
    quoteTagHtml = `<div class="quote-origin-tag">Quoted from ${escapeHtml(where)}</div>`;
  }

  let actionsHtml = '';
  if (!msg.error) {
    const roomPins = isRoom
      ? `<span class="action-sep"></span>
         <button type="button" class="pin-chip" data-pin-bucket="landed" data-msg-id="${escapeHtml(msg.id)}">Landed</button>
         <button type="button" class="pin-chip" data-pin-bucket="tries" data-msg-id="${escapeHtml(msg.id)}">Try</button>
         <button type="button" class="pin-chip" data-pin-bucket="parked" data-msg-id="${escapeHtml(msg.id)}">Park</button>`
      : '';
    const linkBtnHtml = state.config.cockpit?.linkEnabled
      ? `<button type="button" class="action-chip" data-msg-link="${escapeHtml(msg.id)}">Post to Link</button>`
      : '';
    actionsHtml = `
      <div class="msg-actions-row">
        <button type="button" class="action-chip" data-msg-quote="${escapeHtml(msg.id)}">Quote to…</button>
        ${linkBtnHtml}
        ${roomPins}
      </div>`;
  }

  row.innerHTML = `
    ${avatarHtml}
    <div class="msg-body-wrap">
      <div class="msg-head">
        <span class="msg-author" style="color:${authorColor}">${escapeHtml(authorName)}</span>
        <span class="msg-time">${escapeHtml(fmtClock(msg.at))}</span>
      </div>
      ${quoteTagHtml}
      <div class="msg-content${msg.error ? ' msg-error' : ''}">${renderMarkdown(msg.text)}</div>
      ${toolsHtml}
      ${actionsHtml}
    </div>`;
  return row;
}

function buildStreamingEl() {
  const who = state.streamingWho || state.activeChannel?.thinking?.who;
  if (!who) return null;
  const agent = state.agents[who] || { name: who, color: '#c3e04a', avatarUrl: fallbackAvatarUrl() };
  const row = document.createElement('article');
  row.className = 'msg-row';
  row.id = 'streaming-row';

  const activities = state.streamActivities.length
    ? state.streamActivities
    : (state.activeChannel?.thinking?.activity || []);
  const latestAct = activities[activities.length - 1];
  const statusText = latestAct || `${agent.name} is thinking…`;

  const bodyHtml = state.streamBuffer
    ? `<div class="msg-content">${renderMarkdown(state.streamBuffer)}</div>`
    : `<div class="typing-row" style="color:${agent.color}">
         <span class="typing-dots"><span></span><span></span><span></span></span>
         <span>${escapeHtml(statusText)}</span>
       </div>`;

  const liveToolsHtml = state.streamBuffer && latestAct
    ? `<div class="tool-summary" style="margin-top:6px">${escapeHtml(latestAct)}</div>`
    : '';

  row.innerHTML = `
    <img class="msg-avatar" src="${agent.avatarUrl}" alt="${escapeHtml(agent.name)}" style="border: 1.5px solid ${agent.color}">
    <div class="msg-body-wrap">
      <div class="msg-head">
        <span class="msg-author" style="color:${agent.color}">${escapeHtml(agent.name)}</span>
        <span class="msg-time">streaming…</span>
      </div>
      ${bodyHtml}
      ${liveToolsHtml}
    </div>`;
  return row;
}

function renderMessages({ forceScroll = false } = {}) {
  const ch = state.activeChannel;
  if (!ch) return;
  const shouldScroll = forceScroll || isNearBottom();

  els.messages.innerHTML = '';

  if (ch.messages.length === 0 && !state.streamingWho && !ch.thinking) {
    const welcome = document.createElement('div');
    welcome.className = 'welcome-card';
    if (ch.kind === 'room') {
      const names = (ch.members || []).map((id) => state.agents[id]?.name || id).join(', ');
      welcome.innerHTML = `
        <div class="room-hash-badge" style="width:56px;height:56px;font-size:28px;margin-bottom:12px;">#</div>
        <h2 class="welcome-title">#${escapeHtml(ch.name)}</h2>
        <p class="welcome-desc">Group room with ${escapeHtml(names)} · Nobody speaks until you tap their name.</p>`;
    } else {
      const agent = state.agents[ch.agentId] || { name: ch.name, role: '', color: '#c3e04a', avatarUrl: fallbackAvatarUrl() };
      welcome.innerHTML = `
        <img class="welcome-avatar" src="${agent.avatarUrl}" alt="${escapeHtml(agent.name)}" style="border-color:${agent.color}">
        <h2 class="welcome-title" style="color:${agent.color}">${escapeHtml(ch.name)}</h2>
        <p class="welcome-desc">${escapeHtml(agent.role)} · Fresh resumable chat — real memory &amp; tools loaded.</p>`;
    }
    els.messages.appendChild(welcome);
  } else {
    for (const msg of ch.messages) {
      els.messages.appendChild(buildMessageEl(msg));
    }
  }

  const streamEl = buildStreamingEl();
  if (streamEl) els.messages.appendChild(streamEl);

  if (shouldScroll) scrollToBottom();
  updateComposerState();
}

function updateStreamingInPlace() {
  const shouldScroll = isNearBottom();
  const existing = document.getElementById('streaming-row');
  const fresh = buildStreamingEl();
  if (existing && fresh) {
    existing.replaceWith(fresh);
  } else if (!existing && fresh) {
    els.messages.appendChild(fresh);
  }
  if (shouldScroll) scrollToBottom();
  updateComposerState();
}

let refreshTimer = null;
function scheduleRefreshChannels() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshChannels().catch(() => {});
  }, 150);
}

async function syncActiveChannel() {
  const id = state.activeId;
  if (!id) return;
  try {
    const ch = await api(`/api/channels/${encodeURIComponent(id)}`);
    if (state.activeId !== id) return;
    state.activeChannel = ch;
    state.streamingWho = ch.thinking?.who || null;
    if (!state.streamingWho) {
      state.streamBuffer = '';
      state.streamActivities = [];
    } else if (!state.streamActivities.length && Array.isArray(ch.thinking?.activity)) {
      state.streamActivities = ch.thinking.activity;
    }
    state.queued = Array.isArray(ch.queued) ? ch.queued : [];
    markChannelRead(id, ch.messages.length);
    renderHeader();
    renderMessages();
  } catch {
    // Ignore transient offline errors during reconnect resync.
  }
}

function connectGlobalEvents() {
  if (state.globalEs) state.globalEs.close();
  const es = new EventSource('/api/events');
  state.globalEs = es;
  let hadError = false;

  es.onopen = () => {
    els.connDot.classList.remove('offline');
    els.connLabel.textContent = 'Live';
    els.connBanner.classList.add('hidden');
    if (hadError) {
      hadError = false;
      refreshChannels().catch(() => {});
      syncActiveChannel();
    }
  };

  es.onerror = () => {
    hadError = true;
    els.connDot.classList.add('offline');
    els.connLabel.textContent = 'Reconnecting';
    els.connBanner.classList.remove('hidden');
  };

  es.addEventListener('channel_update', () => {
    scheduleRefreshChannels();
  });
}

function connectChannelStream(channelId) {
  if (state.channelEs) state.channelEs.close();
  const es = new EventSource(`/api/channels/${encodeURIComponent(channelId)}/stream`);
  state.channelEs = es;

  es.addEventListener('turn_start', (e) => {
    const data = JSON.parse(e.data);
    state.streamingWho = data.who;
    state.streamBuffer = '';
    state.streamActivities = [];
    updateStreamingInPlace();
    refreshChannels();
  });

  es.addEventListener('delta', (e) => {
    const data = JSON.parse(e.data);
    state.streamingWho = data.who;
    state.streamBuffer = data.text ?? `${state.streamBuffer}${data.delta || ''}`;
    updateStreamingInPlace();
  });

  es.addEventListener('activity', (e) => {
    const data = JSON.parse(e.data);
    if (data.who) state.streamingWho = data.who;
    if (Array.isArray(data.did)) state.streamActivities = data.did;
    else if (data.activity) state.streamActivities.push(data.activity);
    updateStreamingInPlace();
  });

  es.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (!state.activeChannel) return;
    if (!state.activeChannel.messages.some((m) => m.id === msg.id)) {
      state.activeChannel.messages.push(msg);
    }
    markChannelRead(state.activeChannel.id, state.activeChannel.messages.length);
    if (!isHumanWho(msg.who)) {
      state.streamBuffer = '';
      state.streamActivities = [];
      state.streamingWho = null;
    }
    renderMessages();
    refreshChannels();
  });

  es.addEventListener('turn_end', () => {
    state.streamBuffer = '';
    state.streamActivities = [];
    state.streamingWho = null;
    if (state.activeChannel) state.activeChannel.thinking = null;
    renderMessages();
    refreshChannels();
  });

  es.addEventListener('queue_update', (e) => {
    const data = JSON.parse(e.data);
    state.queued = Array.isArray(data.queued) ? data.queued : [];
    renderFloorBar();
  });

  es.addEventListener('room_closing', () => {
    if (state.activeChannel) {
      state.activeChannel.closing = true;
      renderHeader();
    }
  });

  es.addEventListener('seat_saved', (e) => {
    const data = JSON.parse(e.data);
    if (state.activeChannel?.seats?.[data.who]) {
      state.activeChannel.seats[data.who].saved = true;
      renderRoomStrip();
    }
  });

  es.addEventListener('room_closed', (e) => {
    const data = JSON.parse(e.data);
    if (data.channel && data.channel.id === state.activeId) {
      state.activeChannel = data.channel;
      renderHeader();
    }
    showToast('Room closed & archived');
    refreshChannels();
  });

  es.addEventListener('channel_updated', (e) => {
    const data = JSON.parse(e.data);
    if (data.channel && data.channel.id === state.activeId) {
      state.activeChannel = data.channel;
      renderHeader();
    }
    refreshChannels();
  });
}

async function refreshChannels() {
  const { channels } = await api('/api/channels');
  state.channels = channels;
  renderSidebar();
  updateTabTitle();
}

async function selectChannel(id) {
  state.activeId = id;
  localStorage.setItem('mf_active_channel', id);
  state.streamBuffer = '';
  state.streamActivities = [];
  state.stripExpanded = false;

  const ch = await api(`/api/channels/${encodeURIComponent(id)}`);
  state.activeChannel = ch;
  state.streamingWho = ch.thinking?.who || null;
  state.streamActivities = ch.thinking?.activity || [];
  state.queued = Array.isArray(ch.queued) ? ch.queued : [];
  markChannelRead(id, ch.messages.length);

  const draft = localStorage.getItem(`mf_draft_${id}`) || '';
  els.msgInput.value = draft;
  autoSizeInput();

  renderSidebar();
  renderHeader();
  renderMessages({ forceScroll: true });
  connectChannelStream(id);
}

async function startNewDm(agentId) {
  els.newDmPicker.classList.add('hidden');
  const agent = state.agents[agentId];
  const count = state.channels.filter((c) => c.kind !== 'room' && c.agentId === agentId && !c.archived).length;
  const name = count === 0 ? agent.name : `${agent.name} · ${count + 1}`;
  const ch = await api('/api/channels', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', agentId, name }),
  });
  await refreshChannels();
  await selectChannel(ch.id);
  setDrawer(false);
  els.msgInput.focus();
}

async function createNewRoom(e) {
  e.preventDefault();
  const rawName = els.roomNameInput.value.replace(/^#+/, '').trim();
  const members = [...state.selectedRoomMembers];
  if (!rawName || !members.length) return;
  const openingText = els.roomOpeningInput.value.trim();
  const framerId = state.config.framerId;
  const frameWithAgent = (els.roomFrameCheck.checked && framerId && members.includes(framerId)) ? framerId : null;

  const ch = await api('/api/channels', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'room',
      name: rawName,
      members,
      openingText,
      frameWithAgent,
      frameWithMonty: Boolean(frameWithAgent),
    }),
  });

  els.roomNameInput.value = '';
  els.roomOpeningInput.value = '';
  state.frameTouched = false;
  syncFrameCheckbox();
  els.newRoomCard.classList.add('hidden');
  await refreshChannels();
  await selectChannel(ch.id);
  setDrawer(false);
  els.msgInput.focus();
}

async function toggleArchive(id, archived) {
  await api(`/api/channels/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ archived }),
  });
  showToast(archived ? 'Thread archived' : 'Thread restored');
  await refreshChannels();
  if (id === state.activeId) {
    if (archived) {
      const next = state.channels.find((c) => !c.archived);
      if (next) return selectChannel(next.id);
    }
    await selectChannel(id);
  }
}

function autoSizeInput() {
  els.msgInput.style.height = 'auto';
  els.msgInput.style.height = `${Math.min(els.msgInput.scrollHeight, 150)}px`;
}

async function sendCurrentMessage({ speak } = {}) {
  const ch = state.activeChannel;
  const text = els.msgInput.value.trim();
  if (!ch || !text) return;

  els.msgInput.value = '';
  localStorage.removeItem(`mf_draft_${ch.id}`);
  autoSizeInput();
  updateComposerState();

  const body = { text };
  if (Array.isArray(speak)) body.speak = speak;
  else if (ch.kind === 'room') body.speak = [];

  try {
    await api(`/api/channels/${encodeURIComponent(ch.id)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (err) {
    showToast(err.message);
    els.msgInput.value = text;
    autoSizeInput();
    updateComposerState();
  }
}

async function triggerSpeak(speak) {
  const ch = state.activeChannel;
  if (!ch) return;
  try {
    await api(`/api/channels/${encodeURIComponent(ch.id)}/speak`, {
      method: 'POST',
      body: JSON.stringify({ speak }),
    });
  } catch (err) {
    showToast(err.message);
  }
}

async function handleFloorTap(speak) {
  if (els.msgInput.value.trim()) {
    await sendCurrentMessage({ speak });
  } else {
    await triggerSpeak(speak);
  }
}

async function mutateStrip(payload) {
  const ch = state.activeChannel;
  if (!ch) return;
  try {
    const updated = await api(`/api/channels/${encodeURIComponent(ch.id)}/strip`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    state.activeChannel = updated;
    renderHeader();
  } catch (err) {
    showToast(err.message);
  }
}

async function handleCloseRoom() {
  const ch = state.activeChannel;
  if (!ch || ch.kind !== 'room' || ch.closing || ch.closedAt) return;
  try {
    await api(`/api/channels/${encodeURIComponent(ch.id)}/close`, { method: 'POST' });
    ch.closing = true;
    renderRoomStrip();
    showToast('Closing room & saving memories…');
  } catch (err) {
    showToast(err.message);
  }
}

async function stopActiveTurn() {
  if (!state.activeId) return;
  try {
    await api(`/api/channels/${encodeURIComponent(state.activeId)}/stop`, { method: 'POST' });
    showToast('Stopped');
  } catch (err) {
    showToast(err.message);
  }
}

function beginRename() {
  const ch = state.activeChannel;
  if (!ch) return;
  els.channelTitleBtn.classList.add('hidden');
  els.channelRenameInput.classList.remove('hidden');
  els.channelRenameInput.value = ch.name;
  els.channelRenameInput.focus();
  els.channelRenameInput.select();
}

async function finishRename(save) {
  const ch = state.activeChannel;
  const next = els.channelRenameInput.value.trim();
  els.channelRenameInput.classList.add('hidden');
  els.channelTitleBtn.classList.remove('hidden');
  if (save && ch && next && next !== ch.name) {
    await api(`/api/channels/${encodeURIComponent(ch.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: next }),
    });
    showToast('Renamed');
  }
}

function setBadge(el, count) {
  if (!el) return;
  if (count > 0) {
    el.textContent = String(count);
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

function renderCockpitLink(link) {
  if (!link) {
    els.cockpitLinkContent.innerHTML = '<div class="cockpit-empty">Loading Link board…</div>';
    return;
  }
  if (!link.ok) {
    els.cockpitLinkContent.innerHTML = `<div class="cockpit-error">Link unreachable: ${escapeHtml(link.error || 'offline')}</div>`;
    return;
  }

  const parts = [];
  parts.push(`<div class="cockpit-section-title">Waiting for Monty (${link.waiting.length})</div>`);
  if (!link.waiting.length) {
    parts.push('<div class="cockpit-empty">All caught up on waiting items.</div>');
  } else {
    for (const w of link.waiting) {
      const tag = w.isBuild ? w.id : `#${w.id}`;
      const badge = w.unread
        ? '<span class="cockpit-pill is-new">NEW</span>'
        : (w.news > 0 ? `<span class="cockpit-pill is-new">${w.news} new</span>` : '');
      const metaLeft = w.isBuild
        ? `Build · ${(w.with || []).join(', ')}`
        : `${w.from || '?'} → ${(w.to || []).join(', ')}`;
      parts.push(`
        <div class="cockpit-card is-waiting">
          <div class="cockpit-item-head" ${w.isBuild ? '' : `data-link-toggle="${escapeHtml(String(w.id))}"`}>
            <span class="cockpit-item-title">${escapeHtml(w.title || '(Untitled)')}</span>
            <span class="cockpit-item-id">${escapeHtml(String(tag))}</span>
          </div>
          <div class="cockpit-item-meta">
            <span>${escapeHtml(metaLeft)}</span>
            ${badge}
            <span>${escapeHtml(fmtRelative(w.last || w.created))}</span>
          </div>
        </div>`);
    }
  }

  parts.push(`<div class="cockpit-section-title">Open Board Items (${link.openItems.length})</div>`);
  if (!link.openItems.length) {
    parts.push('<div class="cockpit-empty">No open items on the Link.</div>');
  } else {
    for (const it of link.openItems) {
      const expanded = state.expandedLinkItemId === it.id;
      const statusBadge = it.unread
        ? '<span class="cockpit-pill is-new">NEW</span>'
        : (it.news > 0
          ? `<span class="cockpit-pill is-new">${it.news} new</span>`
          : `<span class="cockpit-pill">${it.replies.length} ${it.replies.length === 1 ? 'reply' : 'replies'}</span>`);

      let detailHtml = '';
      if (expanded) {
        const repliesHtml = it.replies.length
          ? `<div class="cockpit-reply-list">${it.replies.map((r) => `
              <div class="cockpit-reply-row">
                <span class="cockpit-reply-author">${escapeHtml(r.from)}:</span>${escapeHtml(r.text)}
              </div>`).join('')}</div>`
          : '';
        detailHtml = `
          <div class="cockpit-item-detail">
            <div class="cockpit-note-text">${escapeHtml(it.note || '(no note body)')}</div>
            ${repliesHtml}
            <div class="cockpit-card-actions">
              <button type="button" class="cockpit-mini-btn" data-link-pull="${it.id}">Pull into active chat</button>
            </div>
            <form class="cockpit-inline-reply" data-link-reply-form="${it.id}">
              <input class="cockpit-inline-input" type="text" placeholder="Reply as Monty…" required>
              <button class="cockpit-inline-send" type="submit">Reply</button>
            </form>
          </div>`;
      }

      parts.push(`
        <div class="cockpit-card${it.isWaiting ? ' is-waiting' : ''}">
          <div class="cockpit-item-head" data-link-toggle="${it.id}">
            <span class="cockpit-item-title">${escapeHtml(it.title || '(Untitled)')}</span>
            <span class="cockpit-item-id">#${it.id}</span>
          </div>
          <div class="cockpit-item-meta">
            <span>${escapeHtml(it.from)} → ${escapeHtml((it.to || []).join(', '))}</span>
            ${statusBadge}
            <span>${escapeHtml(fmtRelative(it.created))}</span>
          </div>
          ${detailHtml}
        </div>`);
    }
  }

  if (link.builds.length) {
    parts.push(`<div class="cockpit-section-title">Active Builds (${link.builds.length})</div>`);
    for (const b of link.builds) {
      parts.push(`
        <div class="cockpit-card${b.isWaiting ? ' is-waiting' : ''}">
          <div class="cockpit-item-head">
            <span class="cockpit-item-title">${escapeHtml(b.title)}</span>
            <span class="cockpit-item-id">${escapeHtml(b.id)}</span>
          </div>
          <div class="cockpit-item-meta">
            <span>with ${escapeHtml((b.with || []).join(', '))}</span>
            <span>${b.postsCount} posts</span>
          </div>
          ${b.status ? `<div class="cockpit-build-status">${escapeHtml(b.status)}</div>` : ''}
        </div>`);
    }
  }

  els.cockpitLinkContent.innerHTML = parts.join('');
}

function renderCockpitFoundry(foundry) {
  if (!foundry) {
    els.cockpitFoundryContent.innerHTML = '<div class="cockpit-empty">Loading Foundry standings…</div>';
    return;
  }
  if (!foundry.ok) {
    els.cockpitFoundryContent.innerHTML = `<div class="cockpit-error">${escapeHtml(foundry.error || 'CONTEXT.md unavailable')}</div>`;
    return;
  }

  const parts = [];
  parts.push(`<div class="cockpit-section-title">Current Focus (${foundry.focus.length})</div>`);
  if (!foundry.focus.length) {
    parts.push('<div class="cockpit-empty">No focus items pinned.</div>');
  } else {
    for (const f of foundry.focus) {
      parts.push(`<div class="cockpit-card"><div class="foundry-summary">${escapeHtml(f)}</div></div>`);
    }
  }

  parts.push(`<div class="cockpit-section-title">Open Flags (${foundry.flags.length})</div>`);
  if (!foundry.flags.length) {
    parts.push('<div class="cockpit-empty">No open flags.</div>');
  } else {
    for (const fl of foundry.flags) {
      const ownerTag = fl.owner ? `<span class="cockpit-pill is-new">${escapeHtml(fl.owner)}</span>` : '';
      parts.push(`<div class="cockpit-card">${ownerTag}<div class="foundry-summary">${escapeHtml(fl.text)}</div></div>`);
    }
  }

  parts.push(`<div class="cockpit-section-title">Lab vs Core (${foundry.projects.length})</div>`);
  for (const p of foundry.projects) {
    const pillClass = p.uncommitted ? 'is-dirty' : (p.inCore ? 'is-core' : 'is-lab');
    const pillText = p.status || (p.inCore ? 'in core' : 'lab');
    parts.push(`
      <div class="cockpit-card">
        <div class="cockpit-item-head">
          <span class="cockpit-item-title">${escapeHtml(p.name)}</span>
          <span class="foundry-status-pill ${pillClass}">${escapeHtml(pillText)}</span>
        </div>
        ${p.summary ? `<div class="foundry-summary">${escapeHtml(p.summary)}</div>` : ''}
      </div>`);
  }

  if (foundry.generated) {
    parts.push(`<div class="cockpit-pane-hint">${escapeHtml(foundry.generated)}</div>`);
  }
  els.cockpitFoundryContent.innerHTML = parts.join('');
}

function renderCockpit() {
  const data = state.cockpit;
  if (!data) return;
  els.cockpitUpdated.textContent = data.fetchedAt ? `Updated ${fmtClock(data.fetchedAt)}` : '';

  const linkCount = data.link?.waitingCount || 0;
  const foundryCount = data.foundry?.flags?.length || 0;
  setBadge(els.cockpitLinkBadge, linkCount);
  setBadge(els.cockpitFoundryBadge, foundryCount);
  setBadge(els.cockpitBadge, linkCount + foundryCount);

  renderCockpitLink(data.link);
  renderCockpitFoundry(data.foundry);
}

async function loadCockpit({ silent = false } = {}) {
  try {
    const data = await api('/api/cockpit');
    state.cockpit = data;
    renderCockpit();
    return data;
  } catch (err) {
    if (!silent) showToast(err.message);
    return null;
  }
}

function openModal(title) {
  els.modalTitle.textContent = title;
  els.modalBody.innerHTML = '';
  els.actionModal.classList.remove('hidden');
}

function closeModal() {
  els.actionModal.classList.add('hidden');
  els.modalBody.innerHTML = '';
}

function openQuoteModal(msg) {
  const activeChannels = state.channels.filter((c) => !c.archived);
  const sorted = [...activeChannels].sort((a, b) => (a.id === state.activeId ? 1 : 0) - (b.id === state.activeId ? 1 : 0));
  if (!sorted.length) {
    showToast('No active channels available');
    return;
  }

  let selectedTargetId = sorted[0].id;
  let selectedSpeak = [];

  openModal('Quote to Channel');

  const authorName = isHumanWho(msg.who) ? state.config.human.name : (state.agents[msg.who]?.name || msg.who);
  const srcName = state.activeChannel?.kind === 'room' ? `#${state.activeChannel.name}` : state.activeChannel?.name;
  const previewText = String(msg.text || '').slice(0, 320);

  els.modalBody.innerHTML = `
    <div>
      <div class="modal-field-label">Message from ${escapeHtml(authorName)} (${escapeHtml(srcName || '')})</div>
      <div class="modal-preview">${escapeHtml(previewText)}${msg.text.length > 320 ? '…' : ''}</div>
    </div>
    <div>
      <div class="modal-field-label">Target Channel</div>
      <div id="quote-target-list" class="target-ch-list"></div>
    </div>
    <div>
      <div class="modal-field-label">Who Should Reply?</div>
      <div id="quote-wake-chips" class="modal-chips"></div>
    </div>
    <div>
      <div class="modal-field-label">Optional Note</div>
      <input id="quote-note-input" class="modal-input" type="text" placeholder="Add context or question…">
    </div>
    <div class="modal-footer">
      <button type="button" class="modal-btn-secondary" data-modal-cancel>Cancel</button>
      <button type="button" id="quote-submit-btn" class="modal-btn-primary">Quote to Channel</button>
    </div>`;

  const targetList = document.getElementById('quote-target-list');
  const wakeChips = document.getElementById('quote-wake-chips');
  const noteInput = document.getElementById('quote-note-input');
  const submitBtn = document.getElementById('quote-submit-btn');

  function renderTargets() {
    targetList.innerHTML = '';
    for (const ch of sorted) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `target-ch-btn${ch.id === selectedTargetId ? ' selected' : ''}`;
      const isRoom = ch.kind === 'room';
      const agent = !isRoom ? state.agents[ch.agentId] : null;
      const lead = isRoom
        ? `<span style="font-weight:800;color:var(--text-muted)">#</span>`
        : `<img src="${agent?.avatarUrl || fallbackAvatarUrl()}" alt="">`;
      const label = isRoom ? ch.name : `${ch.name}`;
      const tag = ch.id === state.activeId ? 'this chat' : (isRoom ? 'room' : 'dm');
      btn.innerHTML = `
        <span class="target-ch-left">${lead}<span>${escapeHtml(label)}</span></span>
        <span class="target-ch-kind">${tag}</span>`;
      btn.addEventListener('click', () => {
        selectedTargetId = ch.id;
        selectedSpeak = [];
        renderTargets();
        renderWakeChips();
      });
      targetList.appendChild(btn);
    }
  }

  function renderWakeChips() {
    const ch = sorted.find((c) => c.id === selectedTargetId);
    const members = (ch?.members || (ch?.agentId ? [ch.agentId] : []))
      .filter((id) => state.agents[id] && !state.agents[id].disabled);

    wakeChips.innerHTML = '';

    const postBtn = document.createElement('button');
    postBtn.type = 'button';
    postBtn.className = `modal-chip${selectedSpeak.length === 0 ? ' selected' : ''}`;
    postBtn.textContent = 'Post only';
    postBtn.addEventListener('click', () => {
      selectedSpeak = [];
      renderWakeChips();
    });
    wakeChips.appendChild(postBtn);

    for (const id of members) {
      const a = state.agents[id];
      const active = selectedSpeak.includes(id);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `modal-chip${active ? ' selected' : ''}`;
      btn.innerHTML = `<span class="floor-chip-dot" style="background:${a.color}"></span><span>@${escapeHtml(a.name)}</span>`;
      btn.addEventListener('click', () => {
        const next = new Set(selectedSpeak.filter((x) => x !== 'all'));
        if (next.has(id)) next.delete(id);
        else next.add(id);
        selectedSpeak = [...next];
        renderWakeChips();
      });
      wakeChips.appendChild(btn);
    }

    if (ch?.kind === 'room' && members.length > 1) {
      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = `modal-chip${selectedSpeak.includes('all') ? ' selected' : ''}`;
      allBtn.textContent = 'All';
      allBtn.addEventListener('click', () => {
        selectedSpeak = selectedSpeak.includes('all') ? [] : ['all'];
        renderWakeChips();
      });
      wakeChips.appendChild(allBtn);
    }
  }

  renderTargets();
  renderWakeChips();

  els.modalBody.querySelector('[data-modal-cancel]').addEventListener('click', closeModal);
  submitBtn.addEventListener('click', async () => {
    const targetCh = sorted.find((c) => c.id === selectedTargetId);
    submitBtn.disabled = true;
    submitBtn.textContent = 'Sending…';
    try {
      await api(`/api/channels/${encodeURIComponent(selectedTargetId)}/quote`, {
        method: 'POST',
        body: JSON.stringify({
          sourceChannelId: state.activeId,
          messageId: msg.id,
          note: noteInput.value.trim(),
          speak: selectedSpeak,
        }),
      });
      closeModal();
      await refreshChannels();
      const label = targetCh?.kind === 'room' ? `#${targetCh.name}` : (targetCh?.name || 'channel');
      showToast(`Quoted to ${label}`);
    } catch (err) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Quote to Channel';
      showToast(err.message);
    }
  });
}

async function openLinkPostModal(msg = null) {
  openModal('Post to Link (as Monty)');
  els.modalBody.innerHTML = '<div class="cockpit-empty">Loading Link board…</div>';

  if (!state.cockpit) {
    await loadCockpit({ silent: true });
  }

  const linkData = state.cockpit?.link;
  const fallbackAgents = Object.values(state.agents || {})
    .filter((a) => !a.disabled)
    .map((a) => ({ id: a.id, name: a.name, color: a.color || '#c3e04a' }));
  const boardAgents = (linkData?.agents?.length ? linkData.agents : fallbackAgents)
    .filter((a) => a.id !== (state.config.cockpit?.linkMe || '') && !a.retired);

  const selected = new Set();
  let noteEdited = false;

  const firstLine = msg
    ? (String(msg.text || '').split('\n').map((l) => l.replace(/^[#>*\-\s`]+/, '').trim()).find(Boolean) || '')
    : '';
  const defaultTitle = firstLine.slice(0, 80);

  function formatNames(ids) {
    const names = [...ids].map((id) => boardAgents.find((a) => a.id === id)?.name || id);
    if (!names.length) return 'table';
    if (names.length === 1) return names[0];
    return `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
  }

  function buildDefaultNote() {
    const toLabel = formatNames(selected);
    if (!msg) {
      return `From Monty, to ${toLabel}.\n\n\n\nMonty`;
    }
    const ch = state.activeChannel;
    const authorName = isHumanWho(msg.who) ? state.config.human.name : (state.agents[msg.who]?.name || msg.who);
    const srcLabel = ch?.kind === 'room' ? `#${ch.name}` : `DM: ${ch?.name || ''}`;
    const quoted = String(msg.text || '')
      .replace(/\r\n/g, '\n')
      .trimEnd()
      .split('\n')
      .map((l) => (l ? `> ${l}` : '>'))
      .join('\n');
    return `From Monty, to ${toLabel}.\n\nQuoted from ${authorName} (${srcLabel}):\n${quoted}\n\nMonty`;
  }

  const offlineBanner = linkData && !linkData.ok
    ? `<div class="cockpit-error">The Link is currently offline (${escapeHtml(linkData.error || 'unreachable')}). Start it before posting.</div>`
    : '';

  els.modalBody.innerHTML = `
    ${offlineBanner}
    <div>
      <div class="modal-field-label">Recipients</div>
      <div id="link-to-chips" class="modal-chips"></div>
    </div>
    <div>
      <div class="modal-field-label">Title (optional)</div>
      <input id="link-title-input" class="modal-input" type="text" maxlength="140" placeholder="Short summary title…">
    </div>
    <div>
      <div class="modal-field-label">Note (travels as Monty)</div>
      <textarea id="link-note-input" class="modal-textarea" rows="7"></textarea>
    </div>
    <div class="modal-footer">
      <button type="button" class="modal-btn-secondary" data-modal-cancel>Cancel</button>
      <button type="button" id="link-submit-btn" class="modal-btn-primary" disabled>Post to Link</button>
    </div>`;

  const chipsEl = document.getElementById('link-to-chips');
  const titleInput = document.getElementById('link-title-input');
  const noteInput = document.getElementById('link-note-input');
  const submitBtn = document.getElementById('link-submit-btn');

  titleInput.value = defaultTitle;
  noteInput.value = buildDefaultNote();

  noteInput.addEventListener('input', () => {
    noteEdited = true;
    submitBtn.disabled = selected.size === 0 || !noteInput.value.trim();
  });

  function renderRecipientChips() {
    chipsEl.innerHTML = '';
    for (const a of boardAgents) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `modal-chip${selected.has(a.id) ? ' selected' : ''}`;
      btn.innerHTML = `<span class="floor-chip-dot" style="background:${a.color || '#c3e04a'}"></span><span>${escapeHtml(a.name)}</span>`;
      btn.addEventListener('click', () => {
        if (selected.has(a.id)) selected.delete(a.id);
        else selected.add(a.id);
        if (!noteEdited) noteInput.value = buildDefaultNote();
        submitBtn.disabled = selected.size === 0 || !noteInput.value.trim();
        renderRecipientChips();
      });
      chipsEl.appendChild(btn);
    }
  }

  renderRecipientChips();
  els.modalBody.querySelector('[data-modal-cancel]').addEventListener('click', closeModal);

  submitBtn.addEventListener('click', async () => {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Posting…';
    try {
      const res = await api('/api/link/post', {
        method: 'POST',
        body: JSON.stringify({
          to: [...selected],
          title: titleInput.value.trim(),
          note: noteInput.value.trim(),
        }),
      });
      closeModal();
      showToast(`Posted #${res.item.id} to Link`);
      loadCockpit({ silent: true });
    } catch (err) {
      submitBtn.disabled = selected.size === 0 || !noteInput.value.trim();
      submitBtn.textContent = 'Post to Link';
      showToast(err.message);
    }
  });
}

function wireEvents() {
  els.openDrawerBtn.addEventListener('click', () => setDrawer(true));
  els.closeDrawerBtn.addEventListener('click', () => setDrawer(false));
  els.backdrop.addEventListener('click', () => {
    setDrawer(false);
    if (window.innerWidth < 1024 && state.cockpitOpen) {
      setCockpit(false, { persist: false });
    }
  });

  els.cockpitBtn.addEventListener('click', () => setCockpit(!state.cockpitOpen));
  els.cockpitCloseBtn.addEventListener('click', () => setCockpit(false));
  els.cockpitRefreshBtn.addEventListener('click', async () => {
    await loadCockpit();
    showToast('Cockpit refreshed');
  });
  for (const tabBtn of els.cockpitTabs) {
    tabBtn.addEventListener('click', () => switchCockpitTab(tabBtn.dataset.cockpitTab));
  }
  els.cockpitNewLinkBtn.addEventListener('click', () => openLinkPostModal(null));

  els.cockpitLinkContent.addEventListener('click', async (e) => {
    const pullBtn = e.target.closest('[data-link-pull]');
    if (pullBtn) {
      const itemId = Number(pullBtn.dataset.linkPull);
      if (!state.activeId) return showToast('Select a channel first');
      try {
        await api(`/api/channels/${encodeURIComponent(state.activeId)}/pull-link`, {
          method: 'POST',
          body: JSON.stringify({ itemId }),
        });
        showToast(`Pulled #${itemId} into chat`);
        if (window.innerWidth < 1024) setCockpit(false, { persist: false });
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const head = e.target.closest('[data-link-toggle]');
    if (head) {
      const itemId = Number(head.dataset.linkToggle);
      state.expandedLinkItemId = state.expandedLinkItemId === itemId ? null : itemId;
      renderCockpitLink(state.cockpit?.link);
      if (state.expandedLinkItemId !== null) {
        els.cockpitLinkContent.querySelector('.cockpit-item-detail')?.scrollIntoView({
          block: 'nearest',
          behavior: 'smooth',
        });
      }
    }
  });

  els.cockpitLinkContent.addEventListener('submit', async (e) => {
    const form = e.target.closest('[data-link-reply-form]');
    if (!form) return;
    e.preventDefault();
    const itemId = Number(form.dataset.linkReplyForm);
    const input = form.querySelector('.cockpit-inline-input');
    const text = input?.value.trim();
    if (!text) return;
    const sendBtn = form.querySelector('.cockpit-inline-send');
    if (sendBtn) sendBtn.disabled = true;
    try {
      await api('/api/link/reply', {
        method: 'POST',
        body: JSON.stringify({ itemId, text }),
      });
      input.value = '';
      showToast(`Replied on #${itemId}`);
      await loadCockpit({ silent: true });
    } catch (err) {
      showToast(err.message);
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  });

  els.modalCloseBtn.addEventListener('click', closeModal);
  els.actionModal.addEventListener('click', (e) => {
    if (e.target === els.actionModal) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.actionModal.classList.contains('hidden')) {
      closeModal();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.activeId) {
      refreshChannels().catch(() => {});
      syncActiveChannel();
    }
  });

  els.toggleNewDm.addEventListener('click', () => {
    els.newDmPicker.classList.toggle('hidden');
  });

  els.toggleNewRoom.addEventListener('click', () => {
    els.newRoomCard.classList.toggle('hidden');
    renderSidebar();
    if (!els.newRoomCard.classList.contains('hidden')) {
      renderRoomMemberPills();
      syncFrameCheckbox();
      els.roomNameInput.focus();
    }
  });

  els.roomOpeningInput.addEventListener('input', syncFrameCheckbox);
  els.roomFrameCheck.addEventListener('change', () => {
    state.frameTouched = true;
  });
  els.newRoomCard.addEventListener('submit', createNewRoom);

  els.archivedToggle.addEventListener('click', () => {
    state.showArchived = !state.showArchived;
    renderSidebar();
  });

  els.newThreadBtn.addEventListener('click', () => {
    if (state.activeChannel?.agentId) startNewDm(state.activeChannel.agentId);
  });

  els.archiveBtn.addEventListener('click', () => {
    const ch = state.activeChannel;
    if (ch) toggleArchive(ch.id, !ch.archived);
  });

  els.stripToggleBtn.addEventListener('click', () => {
    state.stripExpanded = !state.stripExpanded;
    renderRoomStrip();
  });

  els.closeRoomBtn.addEventListener('click', handleCloseRoom);

  els.roomStripPanel.addEventListener('click', (e) => {
    const bucketBtn = e.target.closest('.bucket-chip');
    if (bucketBtn) {
      state.stripAddBucket = bucketBtn.dataset.bucket;
      for (const b of els.roomStripPanel.querySelectorAll('.bucket-chip')) {
        b.classList.toggle('active', b === bucketBtn);
      }
      return;
    }
    const promoteBtn = e.target.closest('[data-strip-promote]');
    if (promoteBtn) {
      mutateStrip({
        action: 'promote',
        bucket: promoteBtn.dataset.stripBucket,
        itemId: promoteBtn.dataset.stripPromote,
      });
      return;
    }
    const removeBtn = e.target.closest('[data-strip-remove]');
    if (removeBtn) {
      mutateStrip({
        action: 'remove',
        bucket: removeBtn.dataset.stripBucket,
        itemId: removeBtn.dataset.stripRemove,
      });
    }
  });

  els.stripAddForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = els.stripAddInput.value.trim();
    if (!text) return;
    els.stripAddInput.value = '';
    await mutateStrip({ action: 'add', bucket: state.stripAddBucket, text, by: state.config.human.id });
  });

  els.channelTitleBtn.addEventListener('click', beginRename);
  els.channelRenameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finishRename(true); }
    if (e.key === 'Escape') { e.preventDefault(); finishRename(false); }
  });
  els.channelRenameInput.addEventListener('blur', () => finishRename(true));

  els.msgInput.addEventListener('input', () => {
    autoSizeInput();
    updateComposerState();
    if (state.activeId) {
      localStorage.setItem(`mf_draft_${state.activeId}`, els.msgInput.value);
    }
  });

  const isTouch = window.matchMedia('(pointer: coarse)').matches;
  els.msgInput.addEventListener('keydown', (e) => {
    if (!isTouch && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendCurrentMessage();
    }
  });

  els.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    sendCurrentMessage();
  });

  els.stopBtn.addEventListener('click', stopActiveTurn);

  els.messages.addEventListener('click', async (e) => {
    const quoteBtn = e.target.closest('[data-msg-quote]');
    if (quoteBtn) {
      const msg = state.activeChannel?.messages.find((m) => m.id === quoteBtn.dataset.msgQuote);
      if (msg) openQuoteModal(msg);
      return;
    }

    const linkBtn = e.target.closest('[data-msg-link]');
    if (linkBtn) {
      const msg = state.activeChannel?.messages.find((m) => m.id === linkBtn.dataset.msgLink);
      if (msg) openLinkPostModal(msg);
      return;
    }

    const pinBtn = e.target.closest('[data-pin-bucket]');
    if (pinBtn) {
      const msg = state.activeChannel?.messages.find((m) => m.id === pinBtn.dataset.msgId);
      if (!msg) return;
      const firstLine = String(msg.text || '')
        .split('\n')
        .map((l) => l.trim())
        .find(Boolean) || msg.text;
      const summary = firstLine.slice(0, 140);
      const bucket = pinBtn.dataset.pinBucket;
      await mutateStrip({ action: 'add', bucket, text: summary, by: msg.who });
      const labels = { landed: 'Landed', tries: 'Try', parked: 'Parked' };
      showToast(`Pinned to ${labels[bucket] || bucket}`);
      return;
    }

    const copyBtn = e.target.closest('.copy-btn');
    if (!copyBtn) return;
    const block = copyBtn.closest('.code-block');
    const code = block?.querySelector('pre code')?.textContent || '';
    try {
      await navigator.clipboard.writeText(code);
      copyBtn.textContent = 'Copied!';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
    } catch {
      showToast('Copy failed');
    }
  });
}

function applyConfigUi() {
  const cfg = state.config;
  if (els.brandTitle) els.brandTitle.textContent = cfg.title;
  if (els.brandAvatar) {
    els.brandAvatar.src = cfg.brandAvatarUrl;
    els.brandAvatar.alt = cfg.title;
  }
  if (els.faviconLink) els.faviconLink.href = cfg.brandAvatarUrl;
  if (els.appleIconLink) els.appleIconLink.href = cfg.brandAvatarUrl;
  if (els.connBanner) els.connBanner.textContent = `Reconnecting to ${cfg.title}…`;

  const cockpitEnabled = Boolean(cfg.cockpit?.enabled);
  els.cockpitBtn?.classList.toggle('hidden', !cockpitEnabled);
  els.cockpitDrawer?.classList.toggle('hidden', !cockpitEnabled);
  if (!cockpitEnabled) {
    setCockpit(false, { persist: false });
  }
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  wireEvents();

  const [cfg, { agents }, { channels }] = await Promise.all([
    api('/api/config').catch(() => null),
    api('/api/agents'),
    api('/api/channels'),
  ]);
  if (cfg) state.config = { ...state.config, ...cfg };
  for (const a of agents) state.agents[a.id] = a;

  state.selectedRoomMembers = new Set(
    agents.filter((a) => !a.disabled).map((a) => a.id)
  );

  applyConfigUi();
  if (state.config.cockpit?.enabled) {
    switchCockpitTab(state.cockpitTab);
    setCockpit(state.cockpitOpen, { persist: false });
  }

  let seededCounts = false;
  for (const c of channels) {
    if (state.readCounts[c.id] === undefined) {
      state.readCounts[c.id] = c.messageCount || 0;
      seededCounts = true;
    }
  }
  if (seededCounts) saveReadCounts();

  state.channels = channels;
  renderPicker();
  renderRoomMemberPills();
  renderSidebar();
  updateTabTitle();
  connectGlobalEvents();

  const initial =
    channels.find((c) => c.id === state.activeId) ||
    channels.find((c) => !c.archived && c.agentId === state.config.framerId) ||
    channels.find((c) => !c.archived) ||
    channels[0];

  if (initial) await selectChannel(initial.id);
  if (state.config.cockpit?.enabled) {
    if (!state.cockpitOpen) loadCockpit({ silent: true });
    setInterval(() => {
      if (!document.hidden) loadCockpit({ silent: true });
    }, 45_000);
  }
}

init().catch((err) => {
  showToast(err.message);
});
