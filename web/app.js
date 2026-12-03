import { PRISM_ICON, createPreviewStudio, markupCaptureUrls, markupSummaryHtml, previewCardHtml } from './preview-studio.js';

function loadReadCounts() {
  try {
    const raw = localStorage.getItem('mf_read_counts');
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const ATTACH_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_ATTACH_BYTES = 10 * 1024 * 1024;
const MAX_ATTACH_PER_MESSAGE = 10;
const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };

const state = {
  agents: {},
  channels: [],
  activeId: localStorage.getItem('mf_active_channel') || null,
  activeChannel: null,
  // Live seats keyed by agentId: { text, activities, since, meta, parallel }.
  streams: new Map(),
  queued: [],
  queuedItems: [],
  globalEs: null,
  channelEs: null,
  showArchived: false,
  models: null,
  modelsLoading: null,
  modelsError: null,
  modelsDirty: false,
  apiSpendUsd: 0,
  modelsOpen: false,
  modelsShowAll: false,
  modelsBusy: new Set(),
  parallelMode: localStorage.getItem('mf_parallel') === '1',
  parallelSelected: new Set(),
  // Uploaded-but-unsent images, per channel: [{ localId, name, previewUrl, status, attachment }].
  pendingByChannel: new Map(),
  pinnedBottom: true,
  config: { title: 'The Floor', shortName: 'Floor', human: { id: 'you', name: 'You', initial: 'Y' }, framerId: null, cockpit: { enabled: false } },
  selectedRoomMembers: new Set(),
  frameTouched: false,
  readCounts: loadReadCounts(),
  cockpitOpen: window.innerWidth >= 1024 && localStorage.getItem('mf_cockpit_open') === '1',
  cockpitTab: localStorage.getItem('mf_cockpit_tab') === 'foundry' ? 'foundry' : 'link',
  cockpit: null,
  expandedLinkItemId: null,
};

const humanId = () => state.config.human?.id || 'you';
const humanName = () => state.config.human?.name || 'You';
const humanInitial = () => state.config.human?.initial || humanName().charAt(0).toUpperCase();
const framerId = () => state.config.framerId || null;
const framerName = () => (framerId() && state.agents[framerId()]?.name) || 'Lead';
const isHumanWho = (who) => who === humanId() || who === 'you' || who === 'hunter';

const els = {
  app: document.getElementById('app'),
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
  roomFrameCheck: document.getElementById('room-frame-check'),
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
  savedBadges: document.getElementById('saved-badges'),
  closeRoomBtn: document.getElementById('close-room-btn'),
  closeRoomLabel: document.getElementById('close-room-label'),
  closeRoomLabelShort: document.getElementById('close-room-label-short'),
  modelsBtn: document.getElementById('models-btn'),
  modelsPopover: document.getElementById('models-popover'),
  modelsPopSub: document.getElementById('models-pop-sub'),
  modelsPopBody: document.getElementById('models-pop-body'),
  modelsCloseBtn: document.getElementById('models-close-btn'),
  modelsSaveDefault: document.getElementById('models-save-default'),
  modelsSpend: document.getElementById('models-spend'),
  messages: document.getElementById('messages'),
  floorBar: document.getElementById('floor-bar'),
  queueStatus: document.getElementById('queue-status'),
  floorChips: document.getElementById('floor-chips'),
  composerWrap: document.getElementById('composer-wrap'),
  composer: document.getElementById('composer'),
  attachTray: document.getElementById('attach-tray'),
  attachBtn: document.getElementById('attach-btn'),
  fileInput: document.getElementById('file-input'),
  msgInput: document.getElementById('msg-input'),
  micBtn: document.getElementById('mic-btn'),
  sendBtn: document.getElementById('send-btn'),
  stopBtn: document.getElementById('stop-btn'),
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightbox-img'),
  lightboxClose: document.getElementById('lightbox-close'),
  lightboxMarkup: document.getElementById('lightbox-markup'),
  previewBtn: document.getElementById('preview-btn'),
  previewLiveDot: document.getElementById('preview-live-dot'),
  toast: document.getElementById('toast'),
};

/* Full-bleed S-Pen The Prism lives in its own module; the Floor only feeds it channel context + Stage B SSE. */
const studio = createPreviewStudio({
  api,
  toast: showToast,
  getChannel: () => state.activeChannel,
  getAgents: () => state.agents,
  onChannel: (channel) => {
    if (adoptActiveChannel(channel)) renderHeader();
    scheduleRefreshChannels();
  },
});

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
  state.pinnedBottom = true;
}

/** Seats currently running in the active channel (local stream state is the live truth). */
function activeSeatIds() {
  return [...state.streams.keys()];
}

function isChannelBusy(ch = state.activeChannel) {
  return Boolean(state.streams.size || ch?.closing);
}

function fmtUsd(n) {
  const v = Number(n);
  return `$${(Number.isFinite(v) ? v : 0).toFixed(2)}`;
}

/** `Carbon · High` / `Opus 5.5 · High · API · $0.42` from a message or turn meta. */
function modelStampText(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const parts = [];
  const label = meta.modelLabel || meta.model;
  if (label) parts.push(String(label));
  if (meta.effort) parts.push(EFFORT_LABELS[meta.effort] || meta.effort);
  if (meta.useApi) parts.push('API');
  if (typeof meta.costUsd === 'number' && meta.costUsd > 0) parts.push(fmtUsd(meta.costUsd));
  return parts.join(' · ');
}

async function copyText(text) {
  const value = String(text ?? '');
  if (navigator.clipboard && window.isSecureContext) {
    try {
      // Some contexts never settle the promise (unfocused/background tab); don't hang the button.
      await Promise.race([
        navigator.clipboard.writeText(value),
        new Promise((_, reject) => setTimeout(() => reject(new Error('clipboard timeout')), 1200)),
      ]);
      return;
    } catch {
      // Permission refused or timed out; fall through to the legacy path.
    }
  }
  // Plain-http LAN access has no async clipboard; fall back to a hidden textarea.
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('Copy failed');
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
  document.title = totalUnread > 0 ? `(${totalUnread}) ${state.config.title}` : state.config.title;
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
  const head = document.createElement('div');
  head.className = 'picker-head';
  head.innerHTML = `
    <span class="picker-title">Start a fresh DM</span>
    <button type="button" class="picker-close" aria-label="Close picker" title="Close">×</button>`;
  head.querySelector('.picker-close').addEventListener('click', () => {
    els.newDmPicker.classList.add('hidden');
  });
  els.newDmPicker.appendChild(head);

  for (const agent of Object.values(state.agents)) {
    if (agent.disabled) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'picker-agent';
    btn.innerHTML = `
      <img src="${agent.avatarUrl}" alt="${escapeHtml(agent.name)}" style="border: 2px solid ${agent.color}">
      <div class="picker-agent-meta">
        <span class="picker-agent-name">New chat with <strong style="color:${agent.color}">${escapeHtml(agent.name)}</strong></span>
        <span class="picker-agent-role">${escapeHtml(agent.role)}</span>
      </div>
      <span class="picker-plus" aria-hidden="true">+</span>`;
    btn.addEventListener('click', () => startNewDm(agent.id));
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
  const fid = framerId();
  const hasFramer = Boolean(fid && state.selectedRoomMembers.has(fid));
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
  const isThinking = Boolean(ch.thinking) || (ch.activeAgents?.length > 0) || (ch.id === state.activeId && state.streams.size > 0);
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
    extraTitleHtml = `<span class="room-mini-avatars">${miniAvatars}</span>`;
  } else {
    const agent = state.agents[ch.agentId] || { name: ch.name, color: '#c3e04a', avatarUrl: '/api/avatars/brand' };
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

  const speakingIds = activeSeatIds();
  const waitingItems = (state.queuedItems && state.queuedItems.length)
    ? state.queuedItems.filter((it) => !it.active)
    : state.queued
        .filter((id) => !speakingIds.includes(id))
        .map((id) => ({ token: null, agentId: id, active: false }));

  els.queueStatus.innerHTML = '';
  if (speakingIds.length || waitingItems.length) {
    if (speakingIds.length) {
      const names = speakingIds.map((id) => state.agents[id]?.name || id);
      const sp = document.createElement('span');
      sp.className = 'queue-speaking-label';
      sp.textContent = names.length > 1
        ? `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]} speaking together`
        : `${names[0]} speaking`;
      els.queueStatus.appendChild(sp);
    }
    if (waitingItems.length) {
      const sep = document.createElement('span');
      sep.className = 'queue-label';
      sep.textContent = speakingIds.length ? '· Up next:' : 'Up next:';
      els.queueStatus.appendChild(sep);

      for (const item of waitingItems) {
        const agent = state.agents[item.agentId];
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'queue-item-pill';
        pill.title = `Remove ${agent?.name || item.agentId} from queue`;
        pill.innerHTML = `<span class="floor-chip-dot" style="background:${agent?.color || '#c3e04a'}"></span><span>${escapeHtml(agent?.name || item.agentId)}</span><span class="queue-item-x" aria-hidden="true">×</span>`;
        pill.addEventListener('click', () => clearFloorQueue(item.token));
        els.queueStatus.appendChild(pill);
      }

      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'queue-clear-btn';
      clearBtn.textContent = 'Clear queue';
      clearBtn.title = 'Clear all waiting turns (keeps current speaker running)';
      clearBtn.addEventListener('click', () => clearFloorQueue(null));
      els.queueStatus.appendChild(clearBtn);
    }
    els.queueStatus.classList.remove('hidden');
  } else {
    els.queueStatus.classList.add('hidden');
  }

  const hasContent = composerHasContent();
  els.floorChips.innerHTML = '';

  const enabledMembers = (ch.members || []).filter((id) => state.agents[id] && !state.agents[id].disabled);
  for (const id of [...state.parallelSelected]) {
    if (!enabledMembers.includes(id)) state.parallelSelected.delete(id);
  }
  const parallel = state.parallelMode;

  const cue = document.createElement('span');
  cue.className = 'floor-bar-cue';
  cue.textContent = parallel ? 'Pick seats:' : 'Tap to speak:';
  els.floorChips.appendChild(cue);

  for (const id of enabledMembers) {
    const agent = state.agents[id];
    const selected = parallel && state.parallelSelected.has(id);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `floor-chip floor-chip-agent${selected ? ' is-selected' : ''}`;
    chip.style.borderColor = `${agent.color}70`;
    chip.style.background = `${agent.color}18`;
    if (parallel) {
      chip.title = selected ? `Deselect ${agent.name}` : `Select ${agent.name} to run together`;
      chip.setAttribute('aria-pressed', String(selected));
      chip.setAttribute('aria-label', `${selected ? 'Deselect' : 'Select'} ${agent.name}`);
      chip.innerHTML = `<span class="floor-chip-dot" style="background:${agent.color}"></span><span>${escapeHtml(agent.name)}</span><span class="floor-chip-check" aria-hidden="true">${selected ? '✓' : '+'}</span>`;
      chip.addEventListener('click', () => {
        if (state.parallelSelected.has(id)) state.parallelSelected.delete(id);
        else state.parallelSelected.add(id);
        updateComposerState();
      });
    } else {
      chip.title = `Tap to prompt ${agent.name} to speak`;
      chip.setAttribute('aria-label', `Prompt ${agent.name} to speak`);
      chip.innerHTML = `<span class="floor-chip-dot" style="background:${agent.color}"></span><span>${escapeHtml(agent.name)}</span><span class="floor-chip-play" style="color:${agent.color}" aria-hidden="true">▸</span>`;
      chip.addEventListener('click', () => handleFloorTap([id]));
    }
    els.floorChips.appendChild(chip);
  }

  if (enabledMembers.length > 1) {
    const allChip = document.createElement('button');
    allChip.type = 'button';
    allChip.className = 'floor-chip floor-chip-all';
    if (parallel) {
      const allSelected = enabledMembers.every((id) => state.parallelSelected.has(id));
      allChip.title = allSelected ? 'Clear selection' : 'Select every seat';
      allChip.innerHTML = `<span>${allSelected ? 'None' : 'All'}</span>`;
      allChip.addEventListener('click', () => {
        if (allSelected) state.parallelSelected.clear();
        else enabledMembers.forEach((id) => state.parallelSelected.add(id));
        updateComposerState();
      });
    } else {
      allChip.title = 'Prompt every agent in order';
      allChip.innerHTML = '<span>All</span><span class="floor-chip-play" aria-hidden="true">▸</span>';
      allChip.addEventListener('click', () => handleFloorTap(['all']));
    }
    els.floorChips.appendChild(allChip);
  }

  const selectedCount = state.parallelSelected.size;
  if (parallel && selectedCount > 0) {
    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'floor-chip floor-chip-run';
    runBtn.textContent = selectedCount > 1 ? `Run Together (${selectedCount})` : 'Run (1)';
    runBtn.title = hasContent
      ? 'Send your message and run the selected seats at the same time'
      : 'Run the selected seats at the same time';
    runBtn.addEventListener('click', () => runSelectedTogether());
    els.floorChips.appendChild(runBtn);
  }

  if (!(parallel && selectedCount > 0)) {
    const postChip = document.createElement('button');
    postChip.type = 'button';
    postChip.className = 'floor-chip floor-chip-post';
    postChip.textContent = 'Post only';
    postChip.title = 'Post your message without prompting any agent';
    postChip.disabled = !hasContent;
    postChip.addEventListener('click', () => sendCurrentMessage({ speak: [] }));
    els.floorChips.appendChild(postChip);
  }

  if (enabledMembers.length > 1) {
    const parToggle = document.createElement('button');
    parToggle.type = 'button';
    parToggle.className = `floor-parallel-toggle${parallel ? ' is-on' : ''}`;
    parToggle.setAttribute('aria-pressed', String(parallel));
    parToggle.title = parallel
      ? 'Parallel on: tap names to select, then Run Together'
      : 'Parallel off: tapping a name prompts them right away';
    parToggle.innerHTML = '<span class="parallel-switch" aria-hidden="true"></span><span>Parallel</span>';
    parToggle.addEventListener('click', () => {
      state.parallelMode = !state.parallelMode;
      state.parallelSelected.clear();
      localStorage.setItem('mf_parallel', state.parallelMode ? '1' : '0');
      updateComposerState();
    });
    els.floorChips.appendChild(parToggle);
  }
}

function composerHasContent() {
  return els.msgInput.value.trim().length > 0
    || readyAttachments().length > 0;
}

function updateComposerState() {
  const ch = state.activeChannel;
  const isRoom = ch?.kind === 'room';
  const agent = ch && !isRoom ? state.agents[ch.agentId] : null;
  const isBusy = isChannelBusy(ch);
  const selectedCount = isRoom && state.parallelMode ? state.parallelSelected.size : 0;

  if (!ch) {
    els.msgInput.placeholder = 'Message…';
  } else if (isRoom) {
    const narrow = window.matchMedia('(max-width: 520px)').matches;
    els.msgInput.placeholder = selectedCount
      ? `Message ${selectedCount} selected seat${selectedCount === 1 ? '' : 's'}…`
      : (narrow ? `Post to #${ch.name}…` : `Post to #${ch.name} (tap a name above to speak)…`);
    els.sendBtn.title = selectedCount
      ? `Send & run ${selectedCount} seat${selectedCount === 1 ? '' : 's'} together`
      : 'Post without waking anyone';
  } else {
    els.msgInput.placeholder = `Message ${agent?.name || ch.name}…`;
    els.sendBtn.title = 'Send';
  }

  els.sendBtn.classList.toggle('hidden', isBusy);
  els.stopBtn.classList.toggle('hidden', !isBusy);
  els.stopBtn.title = state.streams.size > 1 ? 'Stop all seats' : 'Stop';
  els.sendBtn.disabled = !ch || !composerHasContent() || uploadingAttachments().length > 0;
  renderFloorBar();
}

function orderCloseMembersClient(members) {
  const list = Array.isArray(members) ? members : [];
  const fid = framerId();
  if (fid && list.includes(fid)) {
    return [...list.filter((id) => id !== fid), fid];
  }
  return list;
}

function stripStreamingChairDirective(rawText) {
  const src = String(rawText || '');
  const completeRe = /```floor-chair[ \t]*\r?\n[\s\S]*?```/gi;
  let updatingChair = false;
  let cleaned = src.replace(completeRe, () => {
    updatingChair = true;
    return '';
  });
  const openIdx = cleaned.search(/```floor-chair\b/i);
  if (openIdx >= 0) {
    updatingChair = true;
    cleaned = cleaned.slice(0, openIdx);
  }
  return { visibleText: cleaned.trimEnd(), updatingChair };
}

/** Close Room + compact saved count live in the topbar (Rooms only). */
function renderRoomControls() {
  const ch = state.activeChannel;
  const isRoom = ch?.kind === 'room';
  els.closeRoomBtn.classList.toggle('hidden', !isRoom);
  if (!isRoom) {
    els.savedBadges.classList.add('hidden');
    return;
  }

  const ordered = orderCloseMembersClient(ch.members || []);
  const savedIds = ordered.filter((id) => ch.seats?.[id]?.saved);
  if ((ch.closing || ch.closedAt) && ordered.length) {
    els.savedBadges.textContent = `✓ ${savedIds.length}/${ordered.length}`;
    els.savedBadges.title = savedIds.length
      ? `Saved: ${savedIds.map((id) => state.agents[id]?.name || id).join(', ')}`
      : 'No seats saved yet';
    els.savedBadges.classList.toggle('is-complete', savedIds.length === ordered.length);
    els.savedBadges.classList.remove('hidden');
  } else {
    els.savedBadges.classList.add('hidden');
  }

  let long = 'Close Room';
  let short = 'Close';
  if (ch.closing) {
    long = 'Closing…';
    short = `${savedIds.length}/${ordered.length} ✓`;
  } else if (ch.closedAt) {
    long = 'Closed ✓';
    short = 'Closed ✓';
  }
  els.closeRoomLabel.textContent = long;
  els.closeRoomLabelShort.textContent = short;
  els.closeRoomBtn.disabled = Boolean(ch.closing || ch.closedAt);
  els.closeRoomBtn.classList.toggle('is-closing', Boolean(ch.closing));
  els.closeRoomBtn.classList.toggle('is-closed', Boolean(ch.closedAt) && !ch.closing);
}

/** `Prism` glows lime whenever this channel has a staged preview (1 tap straight in); amber while agents work. */
function syncPreviewButton() {
  const p = state.activeChannel?.activePreview || null;
  const working = Boolean(p && Array.isArray(p.workingAgents) && p.workingAgents.length);
  els.previewLiveDot.classList.toggle('hidden', !p);
  els.previewBtn.classList.toggle('is-staged', Boolean(p));
  els.previewBtn.classList.toggle('is-working', working);
  const label = p
    ? `Open in Prism · ${p.contenderB ? `${p.title} vs ${p.contenderB.title}` : p.title}${working ? ' · agent working' : ''}`
    : 'Open The Prism';
  els.previewBtn.title = label;
  els.previewBtn.setAttribute('aria-label', label);
  studio.syncChannel(state.activeChannel);
}

/** Patch the active channel's staged preview from a Stage B SSE frame (channel_updated follows anyway). */
function applyPreviewEvent(type, data) {
  const p = state.activeChannel?.activePreview;
  if (!p || (data.channelId && data.channelId !== state.activeChannel.id)) return false;
  if (type === 'preview_marks_status') {
    if (Array.isArray(data.livingMarks)) p.livingMarks = data.livingMarks;
    p.workingAgents = data.status === 'working' && Array.isArray(data.agents) ? data.agents : [];
    if (data.messageId) p.livingMarksMessageId = data.messageId;
  } else if (type === 'preview_reloaded') {
    if (Array.isArray(data.livingMarks)) p.livingMarks = data.livingMarks;
    if (Number(data.revision) > 0) p.revision = Number(data.revision);
    p.workingAgents = [];
    if (data.beforeSnapshotUrl !== undefined) p.beforeSnapshotUrl = data.beforeSnapshotUrl;
    if (data.beforeSnapshotUrlB !== undefined) p.beforeSnapshotUrlB = data.beforeSnapshotUrlB;
    p.lastReloadSummary = data.summary ?? p.lastReloadSummary;
    p.lastReloadBy = data.by || p.lastReloadBy;
    p.lastReloadedAt = data.lastReloadedAt || p.lastReloadedAt;
  } else if (type === 'preview_pins_updated') {
    if (Array.isArray(data.pins)) p.preflightPins = data.pins;
  }
  return true;
}

function renderHeader() {
  const ch = state.activeChannel;
  if (!ch) return;
  els.app.classList.toggle('in-room', ch.kind === 'room');

  if (ch.kind === 'room') {
    els.activeAvatar.classList.add('hidden');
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

    const agent = state.agents[ch.agentId] || { name: ch.name, role: '', color: '#c3e04a', avatarUrl: '/api/avatars/brand' };
    els.activeAvatar.src = agent.avatarUrl;
    els.activeAvatar.style.border = `2px solid ${agent.color}`;
    els.activeTitle.textContent = ch.name;
    els.activeSubtitle.textContent = ch.archived ? `Archived · ${agent.role}` : agent.role;
  }

  els.archiveBtn.title = ch.archived ? 'Restore thread' : 'Archive thread';
  syncPreviewButton();
  renderRoomControls();
  if (state.modelsOpen) renderModelsPopover();
  updateComposerState();
}

const COPY_ICON = '<svg class="msg-copy-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';

function agentOrFallback(who) {
  return state.agents[who] || { name: who, color: '#c3e04a', avatarUrl: '/api/avatars/brand' };
}

function bandAvatarHtml(who) {
  if (isHumanWho(who)) return `<span class="hunter-avatar" aria-hidden="true">${escapeHtml(humanInitial())}</span>`;
  const agent = agentOrFallback(who);
  return `<img class="msg-avatar" src="${agent.avatarUrl}" alt="" style="border-color:${agent.color}">`;
}

function stampHtml(meta) {
  const stamp = modelStampText(meta);
  if (!stamp) return '';
  const title = meta?.model ? ` title="${escapeHtml(meta.model)}"` : '';
  return `<span class="msg-stamp${meta?.useApi ? ' is-api' : ''}"${title}>${escapeHtml(stamp)}</span>`;
}

/** Only this channel's own attachments can be staged into The Prism (server enforces the same). */
function canMarkUp(url) {
  const id = state.activeChannel?.id;
  return Boolean(id && typeof url === 'string' && url.startsWith(`/api/attachments/${id}/`));
}

function attachmentsHtml(list, skip = null) {
  if (!Array.isArray(list) || !list.length) return '';
  const thumbs = list.map((a) => {
    const url = typeof a?.url === 'string' && a.url.startsWith('/api/attachments/') ? a.url : '';
    if (!url || (skip && skip.has(url))) return '';
    const name = escapeHtml(a.filename || 'image');
    const safeUrl = escapeHtml(url);
    const markUp = canMarkUp(url)
      ? `<button type="button" class="msg-markup-btn" data-markup-src="${safeUrl}" data-markup-name="${name}" title="Open in Prism" aria-label="Open in Prism">${PRISM_ICON}<span>Prism</span></button>`
      : '';
    return `<div class="msg-attach-item"><button type="button" class="msg-attach-thumb" data-lightbox-src="${safeUrl}" data-lightbox-alt="${name}" title="${name}"><img src="${safeUrl}" alt="${name}" loading="lazy" decoding="async"></button>${markUp}</div>`;
  }).join('');
  return thumbs ? `<div class="msg-attachments">${thumbs}</div>` : '';
}

function buildMessageEl(msg) {
  const card = document.createElement('article');
  const isHunter = isHumanWho(msg.who);
  card.className = `msg-card ${isHunter ? 'is-hunter' : 'is-agent'}${msg.error ? ' is-error' : ''}`;
  card.dataset.msgId = msg.id;
  const agent = isHunter ? null : agentOrFallback(msg.who);
  const authorName = isHunter ? humanName() : agent.name;
  const authorColor = isHunter ? '#f2f3f5' : agent.color;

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

  let quoteTagHtml = '';
  if (msg.quote?.source === 'link') {
    quoteTagHtml = `<div class="quote-origin-tag">From Link #${escapeHtml(String(msg.quote.linkItemId || ''))}</div>`;
  } else if (msg.quote?.source === 'floor') {
    const where = msg.quote.sourceChannelKind === 'room'
      ? `#${msg.quote.sourceChannelName}`
      : `DM: ${msg.quote.sourceChannelName}`;
    quoteTagHtml = `<div class="quote-origin-tag">Quoted from ${escapeHtml(where)}</div>`;
  }

  let chairOpsHtml = '';
  if (Array.isArray(msg.chairOps) && msg.chairOps.length > 0) {
    chairOpsHtml = `<div class="msg-chair-ops">${msg.chairOps.map((op) => `<span class="chair-op-pill">${escapeHtml(op)}</span>`).join('')}</div>`;
  }

  const hasText = Boolean(String(msg.text || '').trim());
  const copyBtnHtml = hasText
    ? `<button type="button" class="msg-copy-btn" data-msg-copy="${escapeHtml(msg.id)}" aria-label="Copy message" title="Copy message">${COPY_ICON}<span class="msg-copy-label">Copied ✓</span></button>`
    : '';

  card.innerHTML = `
    <header class="msg-band">
      <div class="msg-band-left">
        ${bandAvatarHtml(msg.who)}
        <span class="msg-author" style="color:${authorColor}">${escapeHtml(authorName)}</span>
        ${isHunter ? '' : stampHtml(msg.meta)}
      </div>
      <div class="msg-band-right">
        <span class="msg-time" title="${escapeHtml(msg.at ? new Date(msg.at).toLocaleString() : '')}">${escapeHtml(fmtClock(msg.at))}</span>
        ${copyBtnHtml}
      </div>
    </header>
    <div class="msg-card-body">
      ${quoteTagHtml}
      ${markupSummaryHtml(msg.markup)}
      ${hasText ? `<div class="msg-content${msg.error ? ' msg-error' : ''}">${renderMarkdown(msg.text)}</div>` : ''}
      ${previewCardHtml(msg)}
      ${attachmentsHtml(msg.attachments, markupCaptureUrls(msg.markup))}
      ${chairOpsHtml}
      ${toolsHtml}
    </div>`;
  return card;
}

/* ---------- Live seats: one streaming card per running agent ---------- */
function streamCardId(who) {
  return `stream-${who}`;
}

function ensureStream(who, seed = {}) {
  let entry = state.streams.get(who);
  if (!entry) {
    entry = { text: '', activities: [], steps: 0, since: new Date().toISOString(), meta: null, parallel: false };
    state.streams.set(who, entry);
  }
  if (seed.since) entry.since = seed.since;
  if (seed.meta) entry.meta = seed.meta;
  if (typeof seed.parallel === 'boolean') entry.parallel = seed.parallel;
  if (Array.isArray(seed.activities) && !entry.activities.length) {
    entry.activities = seed.activities.slice();
    entry.steps = Math.max(entry.steps, entry.activities.length);
  }
  return entry;
}

function metaFrom(src) {
  if (!src || (!src.model && !src.modelLabel)) return null;
  return { model: src.model, modelLabel: src.modelLabel, effort: src.effort, useApi: Boolean(src.useApi) };
}

/** Rebuild live seats from a freshly fetched channel, keeping any text we already streamed. */
function seedStreamsFromChannel(ch) {
  const bySeat = ch?.thinkingBySeat && typeof ch.thinkingBySeat === 'object' ? ch.thinkingBySeat : {};
  const ids = new Set([
    ...Object.keys(bySeat),
    ...(Array.isArray(ch?.activeAgents) ? ch.activeAgents : []),
  ]);
  if (!ids.size && ch?.thinking?.who) ids.add(ch.thinking.who);
  for (const who of [...state.streams.keys()]) {
    if (!ids.has(who)) state.streams.delete(who);
  }
  for (const who of ids) {
    const t = bySeat[who] || (ch.thinking?.who === who ? ch.thinking : {});
    ensureStream(who, {
      since: t.since,
      meta: metaFrom(t),
      parallel: Boolean(t.parallel),
      activities: Array.isArray(t.activity) ? t.activity : [],
    });
  }
}

function buildStreamCardEl(who) {
  const agent = agentOrFallback(who);
  const card = document.createElement('article');
  card.className = 'msg-card is-agent is-streaming';
  card.id = streamCardId(who);
  card.dataset.streamWho = who;
  card.style.setProperty('--seat-color', agent.color);
  card.innerHTML = `
    <header class="msg-band">
      <div class="msg-band-left">
        ${bandAvatarHtml(who)}
        <span class="msg-author" style="color:${agent.color}">${escapeHtml(agent.name)}</span>
        <span class="msg-stamp hidden" data-stream-stamp></span>
      </div>
      <div class="msg-band-right">
        <span class="stream-live"><span class="stream-live-dot" aria-hidden="true"></span><span data-stream-state>live</span></span>
        <button type="button" class="stream-stop-btn hidden" data-stream-stop="${escapeHtml(who)}" title="Stop ${escapeHtml(agent.name)}" aria-label="Stop ${escapeHtml(agent.name)}"><span class="stop-square"></span></button>
      </div>
    </header>
    <div class="msg-card-body">
      <div class="stream-body" data-stream-body></div>
      <div class="stream-activity">
        <span class="stream-activity-dot" aria-hidden="true"></span>
        <span class="stream-activity-text" data-stream-activity-text></span>
        <span class="stream-activity-count" data-stream-activity-count></span>
      </div>
    </div>`;
  return card;
}

function paintStreamCard(card, who) {
  const entry = state.streams.get(who);
  if (!entry) return;
  const agent = agentOrFallback(who);

  const stampEl = card.querySelector('[data-stream-stamp]');
  // turn_start carries the exact model; after a mid-turn reload fall back to the seat's live spec.
  const meta = entry.meta || metaFrom(state.activeChannel?.effectiveModels?.[who]);
  const stamp = modelStampText(meta);
  stampEl.textContent = stamp;
  stampEl.classList.toggle('hidden', !stamp);
  stampEl.classList.toggle('is-api', Boolean(meta?.useApi));
  card.querySelector('[data-stream-state]').textContent = entry.parallel ? 'parallel' : 'live';
  card.querySelector('.stream-stop-btn').classList.toggle('hidden', state.streams.size < 2);

  const { visibleText, updatingChair } = (framerId() && who === framerId())
    ? stripStreamingChairDirective(entry.text)
    : { visibleText: entry.text, updatingChair: false };
  const body = card.querySelector('[data-stream-body]');
  if (visibleText) {
    if (body.dataset.mode !== 'text') {
      body.dataset.mode = 'text';
      body.innerHTML = '<div class="msg-content"></div>';
    }
    const content = body.firstElementChild;
    if (content.__src !== visibleText) {
      content.innerHTML = renderMarkdown(visibleText);
      content.__src = visibleText;
    }
  } else if (body.dataset.mode !== 'typing') {
    body.dataset.mode = 'typing';
    body.innerHTML = `<div class="typing-row" style="color:${agent.color}"><span class="typing-dots"><span></span><span></span><span></span></span><span>${escapeHtml(agent.name)} is thinking…</span></div>`;
  }

  const acts = entry.activities;
  const latest = updatingChair ? 'Updating room…' : acts[acts.length - 1];
  card.querySelector('[data-stream-activity-text]').textContent = latest || (visibleText ? 'Writing…' : 'Warming up…');
  card.querySelector('[data-stream-activity-count]').textContent = entry.steps
    ? `${entry.steps} step${entry.steps === 1 ? '' : 's'}`
    : '';
}

function feedTailAnchor() {
  return document.getElementById('next-door-staged') || document.getElementById('room-closing-card');
}

/** Make the DOM's streaming cards match `state.streams` (add, remove, repaint) without rebuilding the feed. */
function syncStreamCards({ only = null } = {}) {
  const shouldScroll = state.pinnedBottom || isNearBottom();
  for (const card of [...els.messages.querySelectorAll('.msg-card.is-streaming')]) {
    if (!state.streams.has(card.dataset.streamWho)) card.remove();
  }
  for (const who of state.streams.keys()) {
    let card = document.getElementById(streamCardId(who));
    if (!card) {
      els.messages.querySelector('.welcome-card')?.remove();
      card = buildStreamCardEl(who);
      const anchor = feedTailAnchor();
      if (anchor) els.messages.insertBefore(card, anchor);
      else els.messages.appendChild(card);
    }
    if (!only || only === who) paintStreamCard(card, who);
  }
  if (state.activeChannel?.closing) syncClosingCard();
  if (shouldScroll) scrollToBottom();
  if (!only) {
    updateComposerState();
    renderSidebar();
  }
}

function buildRoomClosingCardEl(ch) {
  if (!ch || ch.kind !== 'room' || (!ch.closing && !ch.closedAt)) return null;

  const card = document.createElement('section');
  card.id = 'room-closing-card';
  card.className = `room-closing-card${ch.closing ? ' is-closing' : ' is-closed'}`;

  const orderedMembers = orderCloseMembersClient(ch.members || []);

  if (ch.closing) {
    const stepsHtml = orderedMembers.map((id) => {
      const a = state.agents[id] || { name: id, color: '#c3e04a' };
      const isSaved = Boolean(ch.seats?.[id]?.saved);
      const isActive = state.streams.has(id);
      const isChair = Boolean(framerId() && id === framerId());
      const stateClass = isSaved ? 'is-saved' : (isActive ? 'is-saving' : 'is-waiting');
      const statusLabel = isSaved ? 'Saved ✓' : (isActive ? 'Saving…' : (isChair ? 'Closes last' : 'Waiting'));
      return `
        <span class="closing-seat-pill ${stateClass}" style="--seat-color:${a.color}">
          <span class="closing-seat-dot"></span>
          <span>${escapeHtml(a.name)}</span>
          <span class="closing-seat-state">${escapeHtml(statusLabel)}</span>
        </span>`;
    }).join('');

    card.innerHTML = `
      <div class="closing-card-head">
        <span class="closing-card-title">Closing Room · State Lock</span>
        <span class="closing-card-sub">Peers save first · Chair closes last</span>
      </div>
      <div class="closing-receipt-row">${stepsHtml}</div>`;
    return card;
  }

  const receiptsHtml = orderedMembers.map((id) => {
    const a = state.agents[id] || { name: id, color: '#c3e04a' };
    const isSaved = Boolean(ch.seats?.[id]?.saved);
    return `
      <span class="closing-seat-pill ${isSaved ? 'is-saved' : 'is-unsaved'}" style="--seat-color:${a.color}">
        <span>${escapeHtml(a.name)}</span>
        <span class="closing-seat-state">${isSaved ? 'Saved ✓' : 'Not saved'}</span>
      </span>`;
  }).join('');

  let nextDoorHtml = '';
  if (ch.nextDoor && ch.nextDoor.targetChannelId) {
    const nd = ch.nextDoor;
    const isDm = nd.targetKind === 'dm';
    const dmAgent = isDm ? state.agents[nd.targetAgentId] : null;
    const leadHtml = isDm
      ? `<img class="nd-lead-avatar" src="${dmAgent?.avatarUrl || '/api/avatars/brand'}" alt="" style="border-color:${dmAgent?.color || '#c3e04a'}">`
      : `<span class="nd-lead-hash">#</span>`;
    const miniAvatars = !isDm && Array.isArray(nd.targetMembers) && nd.targetMembers.length
      ? `<span class="nd-mini-avatars">${nd.targetMembers
          .map((m) => state.agents[m])
          .filter(Boolean)
          .map((a) => `<img src="${a.avatarUrl}" alt="${escapeHtml(a.name)}" style="border-color:${a.color}">`)
          .join('')}</span>`
      : '';
    nextDoorHtml = `
      <button type="button" class="next-door-btn" data-next-door-jump="${escapeHtml(nd.targetChannelId)}">
        <span class="nd-lead">${leadHtml}</span>
        <span class="nd-copy">
          <span class="nd-kicker">Next Door</span>
          <span class="nd-label">${escapeHtml(nd.label)}</span>
          ${nd.subtitle ? `<span class="nd-sub">${escapeHtml(nd.subtitle)}</span>` : ''}
        </span>
        <span class="nd-right">
          ${miniAvatars}
          <span class="nd-arrow" aria-hidden="true">→</span>
        </span>
      </button>`;
  } else {
    const activeTargets = state.channels
      .filter((c) => !c.archived && c.id !== ch.id)
      .sort((a, b) => (a.kind === 'room' ? -1 : 1) - (b.kind === 'room' ? -1 : 1))
      .slice(0, 2);
    const quickChips = activeTargets.map((t) => {
      const label = t.kind === 'room' ? `#${t.name}` : `${t.name} DM`;
      return `<button type="button" class="nd-fallback-chip" data-next-door-jump="${escapeHtml(t.id)}">Open ${escapeHtml(label)} →</button>`;
    }).join('');
    nextDoorHtml = `
      <div class="nd-fallback-row">
        ${quickChips}
        <button type="button" class="nd-fallback-chip is-muted" data-open-sidebar>All rooms</button>
      </div>`;
  }

  card.innerHTML = `
    <div class="closing-card-head">
      <span class="closing-card-title">State Locked · Room Closed</span>
      <span class="closing-card-sub">${escapeHtml(fmtClock(ch.closedAt))}</span>
    </div>
    <div class="closing-receipt-row">${receiptsHtml}</div>
    ${nextDoorHtml}`;
  return card;
}

/** Quiet in-feed reminder when Monty has staged a Next Door on a room that is still open. */
function buildStagedNextDoorEl(ch) {
  if (!ch || ch.kind !== 'room' || ch.closing || ch.closedAt || !ch.nextDoor?.targetChannelId) return null;
  const nd = ch.nextDoor;
  const card = document.createElement('section');
  card.id = 'next-door-staged';
  card.className = 'next-door-staged';
  card.innerHTML = `
    <div class="nds-meta">
      <span class="nds-kicker">Next Door staged</span>
      <span class="nds-label">${escapeHtml(nd.label)}</span>
    </div>
    <div class="nds-actions">
      <button type="button" class="nds-btn nds-go" data-next-door-jump="${escapeHtml(nd.targetChannelId)}">Open →</button>
      <button type="button" class="nds-btn" data-next-door-clear aria-label="Clear staged Next Door" title="Clear staged Next Door">×</button>
    </div>`;
  return card;
}

function syncFeedCard(id, fresh) {
  const existing = document.getElementById(id);
  if (existing && fresh) existing.replaceWith(fresh);
  else if (!existing && fresh) els.messages.appendChild(fresh);
  else if (existing && !fresh) existing.remove();
}

function syncClosingCard({ autoScroll = false } = {}) {
  const ch = state.activeChannel;
  const shouldScroll = autoScroll || isNearBottom();
  syncFeedCard('next-door-staged', buildStagedNextDoorEl(ch));
  const closingCard = buildRoomClosingCardEl(ch);
  syncFeedCard('room-closing-card', closingCard);
  if (shouldScroll && closingCard) scrollToBottom();
}

function renderMessages({ forceScroll = false } = {}) {
  const ch = state.activeChannel;
  if (!ch) return;
  const shouldScroll = forceScroll || state.pinnedBottom || isNearBottom();

  els.messages.innerHTML = '';

  if (ch.messages.length === 0 && !state.streams.size) {
    const welcome = document.createElement('div');
    welcome.className = 'welcome-card';
    if (ch.kind === 'room') {
      const names = (ch.members || []).map((id) => state.agents[id]?.name || id).join(', ');
      welcome.innerHTML = `
        <div class="room-hash-badge" style="width:56px;height:56px;font-size:28px;margin-bottom:12px;">#</div>
        <h2 class="welcome-title">#${escapeHtml(ch.name)}</h2>
        <p class="welcome-desc">Group room with ${escapeHtml(names)} · Nobody speaks until you tap their name.</p>`;
    } else {
      const agent = state.agents[ch.agentId] || { name: ch.name, role: '', color: '#c3e04a', avatarUrl: '/api/avatars/brand' };
      welcome.innerHTML = `
        <img class="welcome-avatar" src="${agent.avatarUrl}" alt="${escapeHtml(agent.name)}" style="border-color:${agent.color}">
        <h2 class="welcome-title" style="color:${agent.color}">${escapeHtml(ch.name)}</h2>
        <p class="welcome-desc">${escapeHtml(agent.role)} · Fresh resumable chat — real memory &amp; tools loaded.</p>`;
    }
    els.messages.appendChild(welcome);
  } else {
    const frag = document.createDocumentFragment();
    for (const msg of ch.messages) frag.appendChild(buildMessageEl(msg));
    els.messages.appendChild(frag);
  }

  for (const who of state.streams.keys()) {
    const card = buildStreamCardEl(who);
    els.messages.appendChild(card);
    paintStreamCard(card, who);
  }

  const stagedEl = buildStagedNextDoorEl(ch);
  if (stagedEl) els.messages.appendChild(stagedEl);
  const closingCardEl = buildRoomClosingCardEl(ch);
  if (closingCardEl) els.messages.appendChild(closingCardEl);

  if (shouldScroll) scrollToBottom();
  updateComposerState();
}

/** Insert one finished message above any live seats / tail cards, without rebuilding the feed. */
function appendMessageEl(msg) {
  const shouldScroll = state.pinnedBottom || isNearBottom();
  els.messages.querySelector('.welcome-card')?.remove();
  const el = buildMessageEl(msg);
  const before = els.messages.querySelector('.msg-card.is-streaming') || feedTailAnchor();
  if (before) els.messages.insertBefore(el, before);
  else els.messages.appendChild(el);
  if (shouldScroll) scrollToBottom();
}

let refreshTimer = null;
function scheduleRefreshChannels() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshChannels().catch(() => {});
  }, 150);
}

/**
 * Adopt a channel payload for the active view. Some server events (strip/next-door/runner updates) send the
 * raw channel without `effectiveModels`; keep the last known seat models and re-fetch if overrides changed.
 */
function adoptActiveChannel(next) {
  if (!next || next.id !== state.activeId) return false;
  const prev = state.activeChannel && state.activeChannel.id === next.id ? state.activeChannel : null;
  let merged = next;
  if (!next.effectiveModels) {
    merged = { ...next, effectiveModels: prev?.effectiveModels || null };
    const seatModelsChanged = JSON.stringify(prev?.seatModels || {}) !== JSON.stringify(next.seatModels || {});
    if (!prev?.effectiveModels || seatModelsChanged) scheduleEffectiveModelsRefresh();
  }
  if (!Array.isArray(merged.messages) && prev) merged = { ...merged, messages: prev.messages };
  state.activeChannel = merged;
  return true;
}

let effectiveModelsTimer = null;
function scheduleEffectiveModelsRefresh() {
  if (effectiveModelsTimer) return;
  effectiveModelsTimer = setTimeout(async () => {
    effectiveModelsTimer = null;
    const id = state.activeId;
    if (!id) return;
    try {
      const fresh = await api(`/api/channels/${encodeURIComponent(id)}`);
      if (state.activeId !== id || !state.activeChannel) return;
      state.activeChannel.effectiveModels = fresh.effectiveModels || {};
      state.activeChannel.seatModels = fresh.seatModels || {};
      if (state.modelsOpen) renderModelsPopover();
    } catch {
      // Transient; the next channel event retries.
    }
  }, 120);
}

async function syncActiveChannel() {
  const id = state.activeId;
  if (!id) return;
  try {
    const ch = await api(`/api/channels/${encodeURIComponent(id)}`);
    if (state.activeId !== id) return;
    state.activeChannel = ch;
    seedStreamsFromChannel(ch);
    state.queued = Array.isArray(ch.queued) ? ch.queued : [];
    state.queuedItems = Array.isArray(ch.queuedItems) ? ch.queuedItems : [];
    markChannelRead(id, ch.messages.length);
    renderHeader();
    renderMessages();
  } catch {
    // Ignore transient offline errors during reconnect resync.
  }
}

function setApiSpend() {}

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
      loadModels({ silent: true });
    }
  };

  es.onerror = () => {
    hadError = true;
    els.connDot.classList.add('offline');
    els.connLabel.textContent = 'Reconnecting';
    els.connBanner.classList.remove('hidden');
  };

  es.addEventListener('channel_update', (e) => {
    try {
      const payload = JSON.parse(e.data);
      if (payload?.event === 'api_spend') setApiSpend(payload.data?.totalUsd);
    } catch {
      // Malformed frame; the channel list refresh below still runs.
    }
    scheduleRefreshChannels();
  });

  // Saved defaults changed: seats without a room override now resolve differently.
  es.addEventListener('models_updated', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (state.models) {
        if (data.defaults) state.models.defaults = data.defaults;
        if (data.savedDefaults) state.models.savedDefaults = data.savedDefaults;
      }
    } catch {
      // Ignore; the refetch below is the source of truth.
    }
    scheduleEffectiveModelsRefresh();
    if (state.modelsOpen) renderModelsPopover();
  });
}

function connectChannelStream(channelId) {
  if (state.channelEs) state.channelEs.close();
  const es = new EventSource(`/api/channels/${encodeURIComponent(channelId)}/stream`);
  state.channelEs = es;
  const parse = (e) => {
    try {
      return JSON.parse(e.data);
    } catch {
      return null;
    }
  };

  es.addEventListener('turn_start', (e) => {
    const data = parse(e);
    if (!data?.who) return;
    const entry = ensureStream(data.who, {
      since: data.since,
      meta: metaFrom(data),
      parallel: Boolean(data.parallel),
    });
    entry.text = '';
    entry.activities = [];
    entry.steps = 0;
    if (state.activeChannel) state.activeChannel.activeAgents = data.activeAgents || activeSeatIds();
    syncStreamCards();
  });

  es.addEventListener('delta', (e) => {
    const data = parse(e);
    if (!data?.who) return;
    const isNew = !state.streams.has(data.who);
    const entry = ensureStream(data.who);
    entry.text = typeof data.text === 'string' ? data.text : `${entry.text}${data.delta || ''}`;
    syncStreamCards(isNew ? {} : { only: data.who });
  });

  es.addEventListener('activity', (e) => {
    const data = parse(e);
    if (!data?.who) return;
    const isNew = !state.streams.has(data.who);
    const entry = ensureStream(data.who);
    if (Array.isArray(data.did)) entry.activities = data.did.slice();
    else if (data.activity) entry.activities.push(data.activity);
    entry.steps += 1;
    syncStreamCards(isNew ? {} : { only: data.who });
  });

  es.addEventListener('message', (e) => {
    const msg = parse(e);
    if (!msg || !state.activeChannel) return;
    const known = state.activeChannel.messages.some((m) => m.id === msg.id);
    if (!known) state.activeChannel.messages.push(msg);
    markChannelRead(state.activeChannel.id, state.activeChannel.messages.length);
    if (!isHumanWho(msg.who)) state.streams.delete(msg.who);
    // A channel_updated payload can land first already carrying this message (e.g. a staged preview card),
    // so trust the feed DOM, not just the array, before skipping the append.
    if (!els.messages.querySelector(`[data-msg-id="${CSS.escape(String(msg.id))}"]`)) appendMessageEl(msg);
    syncStreamCards();
    scheduleRefreshChannels();
  });

  es.addEventListener('turn_end', (e) => {
    const data = parse(e) || {};
    if (data.who) {
      state.streams.delete(data.who);
    } else {
      // Stop-all: anything not still reported as running is done.
      const still = new Set(Array.isArray(data.activeAgents) ? data.activeAgents : []);
      for (const who of [...state.streams.keys()]) {
        if (!still.has(who)) state.streams.delete(who);
      }
    }
    if (state.activeChannel) {
      state.activeChannel.activeAgents = Array.isArray(data.activeAgents) ? data.activeAgents : activeSeatIds();
      if (!state.streams.size) state.activeChannel.thinking = null;
    }
    syncStreamCards();
    scheduleRefreshChannels();
  });

  es.addEventListener('queue_update', (e) => {
    const data = parse(e) || {};
    state.queued = Array.isArray(data.queued) ? data.queued : [];
    state.queuedItems = Array.isArray(data.items) ? data.items : [];
    renderFloorBar();
  });

  es.addEventListener('api_spend', (e) => {
    const data = parse(e);
    if (data) setApiSpend(data.totalUsd ?? data.sessionApiSpendUsd);
  });

  es.addEventListener('room_closing', () => {
    if (state.activeChannel) {
      state.activeChannel.closing = true;
      renderHeader();
      syncClosingCard({ autoScroll: true });
    }
  });

  es.addEventListener('seat_saved', (e) => {
    const data = parse(e);
    if (data?.who && state.activeChannel?.seats?.[data.who]) {
      state.activeChannel.seats[data.who].saved = true;
      renderRoomControls();
      syncClosingCard();
    }
  });

  es.addEventListener('room_closed', (e) => {
    const data = parse(e) || {};
    if (adoptActiveChannel(data.channel)) {
      renderHeader();
      syncClosingCard({ autoScroll: true });
    }
    showToast(data.channel?.nextDoor ? 'Room closed · Next Door ready' : 'Room closed & archived');
    scheduleRefreshChannels();
  });

  es.addEventListener('channel_updated', (e) => {
    const data = parse(e) || {};
    if (adoptActiveChannel(data.channel)) {
      renderHeader();
      syncClosingCard();
    }
    scheduleRefreshChannels();
  });

  // Stage B two-way living marks: straight into The Prism (amber pulse → emerald ✓, hot reload, M1·M2·M3 pins).
  for (const type of ['preview_marks_status', 'preview_reloaded', 'preview_pins_updated']) {
    es.addEventListener(type, (e) => {
      const data = parse(e);
      if (!data || state.activeId !== channelId) return;
      const open = studio.isOpen();
      if (open) studio.onPreviewEvent(type, data);
      if (applyPreviewEvent(type, data)) syncPreviewButton();
      if (!open && type === 'preview_reloaded') {
        const who = state.agents[data.by]?.name || data.by || 'Agent';
        const n = Array.isArray(data.resolved) ? data.resolved.length : 0;
        showToast(`The Prism reloaded · ${who} ✓${n ? ` ${n} mark${n === 1 ? '' : 's'}` : ''}`);
      }
    });
  }
}

async function refreshChannels() {
  const { channels } = await api('/api/channels');
  state.channels = channels;
  renderSidebar();
  updateTabTitle();
}

async function selectChannel(id) {
  const switching = state.activeId !== id;
  state.activeId = id;
  localStorage.setItem('mf_active_channel', id);
  if (switching) {
    state.streams.clear();
    state.parallelSelected.clear();
    state.modelsShowAll = false;
  }

  const ch = await api(`/api/channels/${encodeURIComponent(id)}`);
  if (state.activeId !== id) return;
  state.activeChannel = ch;
  seedStreamsFromChannel(ch);
  state.queued = Array.isArray(ch.queued) ? ch.queued : [];
  state.queuedItems = Array.isArray(ch.queuedItems) ? ch.queuedItems : [];
  markChannelRead(id, ch.messages.length);

  const draft = localStorage.getItem(`mf_draft_${id}`) || '';
  els.msgInput.value = draft;
  autoSizeInput();
  renderAttachTray();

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
  const fid = framerId();
  const frameWithLead = Boolean(fid && els.roomFrameCheck.checked && members.includes(fid));

  const ch = await api('/api/channels', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'room',
      name: rawName,
      members,
      openingText,
      frameWithLead,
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

/* ---------- Image attachments (paste / drop / pick) ---------- */
function pendingList(channelId = state.activeId) {
  if (!channelId) return [];
  let list = state.pendingByChannel.get(channelId);
  if (!list) {
    list = [];
    state.pendingByChannel.set(channelId, list);
  }
  return list;
}

function readyAttachments() {
  return pendingList().filter((p) => p.status === 'ready' && p.attachment);
}

function uploadingAttachments() {
  return pendingList().filter((p) => p.status === 'uploading');
}

function renderAttachTray() {
  const list = state.activeId ? (state.pendingByChannel.get(state.activeId) || []) : [];
  els.attachTray.classList.toggle('hidden', !list.length);
  els.attachTray.innerHTML = list.map((p) => `
    <div class="attach-pending is-${p.status}" title="${escapeHtml(p.status === 'error' ? `${p.name} · upload failed` : p.name)}">
      <img src="${p.previewUrl}" alt="${escapeHtml(p.name)}">
      ${p.status === 'uploading' ? '<span class="attach-spinner" aria-label="Uploading"></span>' : ''}
      ${p.status === 'error' ? '<span class="attach-error-mark" aria-label="Upload failed">!</span>' : ''}
      <button type="button" class="attach-remove" data-attach-remove="${p.localId}" aria-label="Remove image">×</button>
    </div>`).join('');
  updateComposerState();
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not read image'));
    reader.readAsDataURL(file);
  });
}

async function uploadPending(channelId, pending, file) {
  try {
    const dataBase64 = await readFileAsDataUrl(file);
    const res = await api(`/api/channels/${encodeURIComponent(channelId)}/attachments`, {
      method: 'POST',
      body: JSON.stringify({ filename: pending.name, mimeType: file.type, dataBase64 }),
    });
    pending.attachment = res.attachment;
    pending.status = 'ready';
  } catch (err) {
    pending.status = 'error';
    showToast(`Upload failed: ${err.message}`);
  }
  if (state.activeId === channelId) renderAttachTray();
}

function addImageFiles(files, { pasted = false } = {}) {
  const ch = state.activeChannel;
  if (!ch) return;
  const list = pendingList(ch.id);
  let rejected = 0;
  for (const file of [...(files || [])]) {
    if (!file) continue;
    if (!ATTACH_MIME.has(file.type)) {
      rejected += 1;
      continue;
    }
    if (file.size > MAX_ATTACH_BYTES) {
      showToast(`${file.name || 'Image'} is larger than 10 MB`);
      continue;
    }
    if (list.length >= MAX_ATTACH_PER_MESSAGE) {
      showToast(`Up to ${MAX_ATTACH_PER_MESSAGE} images per message`);
      break;
    }
    const ext = file.type.split('/')[1] === 'jpeg' ? 'jpg' : file.type.split('/')[1];
    const genericName = !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name);
    const name = pasted && genericName ? `screenshot-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}` : (file.name || `image.${ext}`);
    const pending = {
      localId: `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      previewUrl: URL.createObjectURL(file),
      status: 'uploading',
      attachment: null,
    };
    list.push(pending);
    uploadPending(ch.id, pending, file);
  }
  if (rejected) showToast('Only PNG, JPEG, WEBP, or GIF images can be attached');
  renderAttachTray();
}

function removePendingAttachment(localId) {
  const list = pendingList();
  const idx = list.findIndex((p) => p.localId === localId);
  if (idx < 0) return;
  URL.revokeObjectURL(list[idx].previewUrl);
  list.splice(idx, 1);
  renderAttachTray();
}

function imageFilesFrom(dataTransfer) {
  if (!dataTransfer) return [];
  const out = [];
  for (const item of [...(dataTransfer.items || [])]) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) out.push(f);
    }
  }
  if (!out.length) {
    for (const f of [...(dataTransfer.files || [])]) {
      if (f.type.startsWith('image/')) out.push(f);
    }
  }
  return out;
}

/* ---------- Send / speak ---------- */
async function sendCurrentMessage({ speak, parallel = false } = {}) {
  const ch = state.activeChannel;
  if (!ch) return;
  if (uploadingAttachments().length) {
    showToast('Images are still uploading…');
    return;
  }
  const text = els.msgInput.value.trim();
  const ready = readyAttachments();
  if (!text && !ready.length) return;

  // A Parallel selection in a room rides the main Send button too.
  let speakList = speak;
  let runParallel = parallel;
  const usedSelection = !Array.isArray(speakList) && ch.kind === 'room' && state.parallelMode && state.parallelSelected.size > 0;
  if (usedSelection) {
    speakList = [...state.parallelSelected];
    runParallel = speakList.length > 1;
  }

  const sentIds = new Set(ready.map((p) => p.localId));
  state.pendingByChannel.set(ch.id, pendingList(ch.id).filter((p) => !sentIds.has(p.localId)));
  els.msgInput.value = '';
  localStorage.removeItem(`mf_draft_${ch.id}`);
  autoSizeInput();
  renderAttachTray();

  const body = { text };
  if (ready.length) body.attachments = ready.map((p) => ({ id: p.attachment.id, url: p.attachment.url }));
  if (Array.isArray(speakList)) body.speak = speakList;
  else if (ch.kind === 'room') body.speak = [];
  if (runParallel) body.parallel = true;

  try {
    await api(`/api/channels/${encodeURIComponent(ch.id)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    for (const p of ready) URL.revokeObjectURL(p.previewUrl);
    if (usedSelection || runParallel) {
      state.parallelSelected.clear();
      updateComposerState();
    }
  } catch (err) {
    showToast(err.message);
    if (!els.msgInput.value.trim()) els.msgInput.value = text;
    state.pendingByChannel.set(ch.id, [...ready, ...pendingList(ch.id)]);
    autoSizeInput();
    renderAttachTray();
  }
}

async function triggerSpeak(speak, { parallel = false } = {}) {
  const ch = state.activeChannel;
  if (!ch) return;
  try {
    await api(`/api/channels/${encodeURIComponent(ch.id)}/speak`, {
      method: 'POST',
      body: JSON.stringify(parallel ? { speak, parallel: true } : { speak }),
    });
  } catch (err) {
    showToast(err.message);
  }
}

async function handleFloorTap(speak, { parallel = false } = {}) {
  if (composerHasContent()) {
    await sendCurrentMessage({ speak, parallel });
  } else {
    await triggerSpeak(speak, { parallel });
  }
}

async function runSelectedTogether() {
  const speak = [...state.parallelSelected];
  if (!speak.length) return;
  state.parallelSelected.clear();
  updateComposerState();
  await handleFloorTap(speak, { parallel: speak.length > 1 });
}

async function clearNextDoor() {
  const ch = state.activeChannel;
  if (!ch) return;
  try {
    const updated = await api(`/api/channels/${encodeURIComponent(ch.id)}/next-door`, { method: 'DELETE' });
    state.activeChannel = updated;
    renderHeader();
    syncClosingCard();
    showToast('Next Door cleared');
  } catch (err) {
    showToast(err.message);
  }
}

async function openNextDoor(targetId) {
  if (!targetId) return;
  try {
    await refreshChannels();
    await selectChannel(targetId);
    setDrawer(false);
  } catch (err) {
    showToast(err.message || 'Target room unavailable');
  }
}

async function handleCloseRoom() {
  const ch = state.activeChannel;
  if (!ch || ch.kind !== 'room' || ch.closing || ch.closedAt) return;
  try {
    await api(`/api/channels/${encodeURIComponent(ch.id)}/close`, { method: 'POST' });
    ch.closing = true;
    renderRoomControls();
    syncClosingCard({ autoScroll: true });
    showToast(framerId() ? `Closing room · peers first, ${framerName()} last…` : 'Closing room · saving all seats…');
  } catch (err) {
    showToast(err.message);
  }
}

async function stopActiveTurn() {
  if (!state.activeId) return;
  const count = state.streams.size;
  try {
    await api(`/api/channels/${encodeURIComponent(state.activeId)}/stop`, { method: 'POST', body: '{}' });
    showToast(count > 1 ? `Stopped ${count} seats` : 'Stopped');
  } catch (err) {
    showToast(err.message);
  }
}

async function stopSeat(agentId) {
  if (!state.activeId || !agentId) return;
  try {
    await api(`/api/channels/${encodeURIComponent(state.activeId)}/stop`, {
      method: 'POST',
      body: JSON.stringify({ agentId }),
    });
    showToast(`Stopped ${state.agents[agentId]?.name || agentId}`);
  } catch (err) {
    showToast(err.message);
  }
}

async function clearFloorQueue(token = null) {
  if (!state.activeId) return;
  try {
    const res = await api(`/api/channels/${encodeURIComponent(state.activeId)}/queue/clear`, {
      method: 'POST',
      body: JSON.stringify(token ? { token } : {}),
    });
    state.queued = Array.isArray(res.queued) ? res.queued : [];
    state.queuedItems = Array.isArray(res.items) ? res.items : [];
    renderFloorBar();
    showToast(token ? 'Removed from queue' : 'Queue cleared');
  } catch (err) {
    showToast(err.message);
  }
}

/* ---------- Models popover (per-seat model / effort / API) ---------- */
async function loadModels({ silent = false, force = false } = {}) {
  if (state.modelsLoading && !force) return state.modelsLoading;
  const pending = api(`/api/models${force ? '?refresh=1' : ''}`)
    .then((data) => {
      state.models = data;
      state.modelsError = null;
      setApiSpend(data.sessionApiSpendUsd ?? data.apiSpend?.totalUsd ?? 0);
      return data;
    })
    .catch((err) => {
      state.modelsError = err.message || 'Could not load models';
      if (!silent) showToast(state.modelsError);
      return null;
    })
    .finally(() => {
      state.modelsLoading = null;
      if (state.modelsOpen) renderModelsPopover();
    });
  state.modelsLoading = pending;
  return pending;
}

function engineFor(agentId) {
  return state.models?.agents?.find((a) => a.id === agentId)?.engine || null;
}

function familiesFor(engine) {
  if (engine === 'agy') {
    return (state.models?.antigravity?.families || []).map((f) => ({
      id: f.id,
      label: f.label,
      efforts: Array.isArray(f.efforts) ? f.efforts : [],
      variants: Array.isArray(f.models) ? f.models : [],
      apiEligible: false,
    }));
  }
  if (engine === 'claude') {
    return (state.models?.claude?.models || []).map((m) => ({
      id: m.id,
      label: m.label,
      efforts: Array.isArray(m.efforts) ? m.efforts : [],
      variants: [],
      apiEligible: m.apiEligible === true,
    }));
  }
  return [];
}

function findFamily(families, spec) {
  if (!spec) return null;
  for (const id of [spec.model, spec.resolvedModel].filter(Boolean)) {
    const fam = families.find((f) => f.id === id) || families.find((f) => f.variants.some((v) => v.id === id));
    if (fam) return fam;
  }
  return null;
}

function variantLabel(v) {
  if (v.variant) return v.variant.charAt(0).toUpperCase() + v.variant.slice(1);
  return v.shortLabel || v.label || v.id;
}

function modelSeatRows() {
  const ch = state.activeChannel;
  if (!ch) return [];
  const members = (ch.members || []).filter((id) => state.agents[id] && !state.agents[id].disabled);
  const rows = members.map((id) => ({
    agentId: id,
    scope: 'channel',
    spec: ch.effectiveModels?.[id] || state.models?.defaults?.[id] || null,
  }));
  if (ch.kind !== 'room' && state.modelsShowAll) {
    for (const a of Object.values(state.agents)) {
      if (a.disabled || members.includes(a.id)) continue;
      rows.push({ agentId: a.id, scope: 'default', spec: state.models?.defaults?.[a.id] || null });
    }
  }
  return rows;
}

function seatRowHtml(row, isRoom) {
  const agent = agentOrFallback(row.agentId);
  const engine = engineFor(row.agentId);
  const families = familiesFor(engine);
  const spec = row.spec;
  const fam = findFamily(families, spec);
  const busy = state.modelsBusy.has(row.agentId);
  const dis = busy ? ' disabled' : '';

  const famOptions = families.map((f) => `<option value="${escapeHtml(f.id)}"${f === fam ? ' selected' : ''}>${escapeHtml(f.label)}</option>`);
  if (!fam) {
    famOptions.unshift(`<option value="" selected disabled>${escapeHtml(spec?.modelLabel || spec?.model || 'Choose…')}</option>`);
  }

  let secondHtml;
  if (fam && fam.efforts.length) {
    const cur = fam.efforts.includes(spec?.effort) ? spec.effort : null;
    const opts = fam.efforts.map((e) => `<option value="${escapeHtml(e)}"${e === cur ? ' selected' : ''}>${escapeHtml(EFFORT_LABELS[e] || e)}</option>`);
    if (!cur) opts.unshift('<option value="" selected disabled>Effort</option>');
    secondHtml = `<select class="model-select model-select-effort" data-seat-effort aria-label="${escapeHtml(agent.name)} effort"${dis}>${opts.join('')}</select>`;
  } else if (fam && fam.variants.length > 1) {
    const curId = [spec?.model, spec?.resolvedModel].find((id) => fam.variants.some((v) => v.id === id));
    const opts = fam.variants.map((v) => `<option value="${escapeHtml(v.id)}"${v.id === curId ? ' selected' : ''}>${escapeHtml(variantLabel(v))}</option>`);
    secondHtml = `<select class="model-select model-select-effort" data-seat-variant aria-label="${escapeHtml(agent.name)} variant"${dis}>${opts.join('')}</select>`;
  } else {
    secondHtml = '<select class="model-select model-select-effort" disabled aria-label="No effort levels"><option>—</option></select>';
  }

  let sourceLabel;
  let resetHtml = '';
  if (row.scope === 'default') {
    sourceLabel = 'global default';
  } else if (spec?.source === 'channel') {
    sourceLabel = isRoom ? 'this room' : 'this chat';
    resetHtml = `<button type="button" class="model-reset-btn" data-seat-reset title="Reset to ${escapeHtml(agent.name)}'s default"${dis}>Reset</button>`;
  } else {
    sourceLabel = spec?.source === 'default' ? 'saved default' : 'built-in';
  }

  return `
    <div class="model-seat${busy ? ' is-busy' : ''}" data-seat-agent="${escapeHtml(row.agentId)}" data-seat-scope="${row.scope}">
      <div class="model-seat-head">
        <span class="model-seat-dot" style="background:${agent.color}"></span>
        <span class="model-seat-name">${escapeHtml(agent.name)}</span>
        <span class="model-seat-source">${escapeHtml(sourceLabel)}</span>
        ${resetHtml}
      </div>
      <div class="model-seat-controls">
        <select class="model-select model-select-family" data-seat-family aria-label="${escapeHtml(agent.name)} model"${dis || (!families.length ? ' disabled' : '')}>${famOptions.join('')}</select>
        ${secondHtml}
      </div>
    </div>`;
}

function renderModelsPopover({ force = false } = {}) {
  const ch = state.activeChannel;
  const body = els.modelsPopBody;
  const active = document.activeElement;
  if (!force && active && active.tagName === 'SELECT' && els.modelsPopover.contains(active)) {
    // Don't yank an open dropdown out from under Hunter; repaint once it loses focus.
    state.modelsDirty = true;
    return;
  }
  state.modelsDirty = false;
  if (!ch) {
    els.modelsPopSub.textContent = '';
    body.innerHTML = '<div class="models-empty">Pick a chat first.</div>';
    return;
  }
  const isRoom = ch.kind === 'room';
  els.modelsPopSub.textContent = isRoom ? `#${ch.name} · applies to this room` : `${ch.name} · applies to this chat`;
  els.modelsSaveDefault.closest('label').classList.toggle('hidden', !state.models);

  if (!state.models) {
    body.innerHTML = state.modelsError
      ? `<div class="models-empty">Couldn't load models (${escapeHtml(state.modelsError)}). <button type="button" class="models-link-btn" data-models-retry>Retry</button></div>`
      : '<div class="models-empty">Loading models…</div>';
    return;
  }

  const parts = modelSeatRows().map((row) => seatRowHtml(row, isRoom));
  if (!isRoom) {
    const others = Object.values(state.agents).filter((a) => !a.disabled && !(ch.members || []).includes(a.id));
    if (others.length) {
      parts.push(`<button type="button" class="models-link-btn models-show-all" data-models-show-all>${state.modelsShowAll ? 'Hide other crew' : 'Show all crew'}</button>`);
      if (state.modelsShowAll) parts.push('<div class="models-note">Other crew rows change their global default.</div>');
    }
  }
  if (state.models.antigravity?.source === 'fallback') {
    parts.push('<div class="models-note">Antigravity list offline · showing the built-in list.</div>');
  }
  body.innerHTML = parts.join('');
  const budget = Number(state.models.apiMaxBudgetUsd);
  els.modelsSpend.title = Number.isFinite(budget) && budget > 0 ? `Per-turn API budget cap: ${fmtUsd(budget)}` : '';
}

function positionModelsPopover() {
  const pop = els.modelsPopover;
  if (window.innerWidth <= 600) {
    pop.style.top = '';
    pop.style.right = '';
    return;
  }
  const r = els.modelsBtn.getBoundingClientRect();
  const width = Math.min(420, window.innerWidth - 16);
  let right = Math.max(8, window.innerWidth - r.right);
  if (window.innerWidth - right - width < 8) right = Math.max(8, window.innerWidth - width - 8);
  pop.style.top = `${Math.round(r.bottom + 6)}px`;
  pop.style.right = `${Math.round(right)}px`;
}

function setModelsOpen(open) {
  state.modelsOpen = Boolean(open);
  els.modelsPopover.classList.toggle('hidden', !state.modelsOpen);
  els.modelsBtn.classList.toggle('active', state.modelsOpen);
  els.modelsBtn.setAttribute('aria-expanded', String(state.modelsOpen));
  if (!state.modelsOpen) return;
  renderModelsPopover();
  positionModelsPopover();
  loadModels({ silent: Boolean(state.models) });
}

async function applySeatModel(agentId, scope, payload) {
  const ch = state.activeChannel;
  if (!ch || state.modelsBusy.has(agentId)) return;
  const name = state.agents[agentId]?.name || agentId;
  state.modelsBusy.add(agentId);
  renderModelsPopover();
  try {
    if (scope === 'default') {
      const res = await api('/api/models/defaults', {
        method: 'PATCH',
        body: JSON.stringify({ agentId, ...payload }),
      });
      const { ok, ...models } = res;
      state.models = { ...state.models, ...models };
      const d = state.models.defaults?.[agentId];
      showToast(`${name} default → ${modelStampText({ modelLabel: d?.modelLabel, effort: d?.effort, useApi: d?.useApi }) || 'saved'}`);
    } else {
      const saveAsDefault = els.modelsSaveDefault.checked && !payload.reset;
      const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/models`, {
        method: 'PATCH',
        body: JSON.stringify({ agentId, ...payload, ...(saveAsDefault ? { saveAsDefault: true } : {}) }),
      });
      if (res.channel) adoptActiveChannel(res.channel);
      const s = res.seatModel;
      const label = payload.reset
        ? 'back to default'
        : (modelStampText({ modelLabel: s?.modelLabel, effort: s?.effort, useApi: s?.useApi }) || 'updated');
      showToast(`${name} → ${label}${res.savedAsDefault ? ' · saved as default' : ''}`);
      if (res.savedAsDefault) loadModels({ silent: true });
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    state.modelsBusy.delete(agentId);
    renderModelsPopover({ force: true });
  }
}

function handleModelsChange(e) {
  const row = e.target.closest('[data-seat-agent]');
  if (!row) return;
  const agentId = row.dataset.seatAgent;
  const scope = row.dataset.seatScope;
  const families = familiesFor(engineFor(agentId));
  const spec = modelSeatRows().find((r) => r.agentId === agentId)?.spec || null;

  if (e.target.matches('[data-seat-family]')) {
    const fam = families.find((f) => f.id === e.target.value);
    if (!fam) return;
    const payload = { model: fam.id };
    if (fam.efforts.length) {
      payload.effort = fam.efforts.includes(spec?.effort)
        ? spec.effort
        : (fam.efforts.includes('medium') ? 'medium' : fam.efforts[0]);
    } else if (fam.variants.length) {
      payload.model = fam.variants[0].id;
    }
    applySeatModel(agentId, scope, payload);
    return;
  }
  if (e.target.matches('[data-seat-effort]')) {
    const fam = findFamily(families, spec);
    if (!fam || !e.target.value) return;
    applySeatModel(agentId, scope, { model: fam.id, effort: e.target.value });
    return;
  }
  if (e.target.matches('[data-seat-variant]')) {
    applySeatModel(agentId, scope, { model: e.target.value });
  }
}

function handleModelsClick(e) {
  if (e.target.closest('[data-models-retry]')) {
    loadModels({ force: true });
    renderModelsPopover();
    return;
  }
  if (e.target.closest('[data-models-show-all]')) {
    state.modelsShowAll = !state.modelsShowAll;
    renderModelsPopover();
    return;
  }
  const row = e.target.closest('[data-seat-agent]');
  if (!row) return;
  const agentId = row.dataset.seatAgent;
  const scope = row.dataset.seatScope;
  if (e.target.closest('[data-seat-reset]')) {
    applySeatModel(agentId, scope, { reset: true });
  }
}

async function saveCurrentSeatsAsDefault() {
  const rows = modelSeatRows().filter((r) => r.spec && r.spec.model);
  if (!rows.length) return;
  const defaults = {};
  for (const r of rows) {
    const spec = { model: r.spec.model };
    if (r.spec.effort) spec.effort = r.spec.effort;
    defaults[r.agentId] = spec;
  }
  try {
    const res = await api('/api/models/defaults', {
      method: 'PATCH',
      body: JSON.stringify({ defaults }),
    });
    const { ok, ...models } = res;
    state.models = { ...state.models, ...models };
    showToast('Saved current seats as default ✓');
    renderModelsPopover({ force: true });
  } catch (err) {
    showToast(err.message || 'Could not save defaults');
  }
}

/* ---------- Lightbox ---------- */
function openLightbox(src, alt = '') {
  if (!src) return;
  els.lightboxImg.src = src;
  els.lightboxImg.alt = alt;
  els.lightboxMarkup.dataset.markupSrc = src;
  els.lightboxMarkup.dataset.markupName = alt;
  els.lightboxMarkup.classList.toggle('hidden', !canMarkUp(src));
  els.lightbox.classList.remove('hidden');
  els.lightboxClose.focus();
}

function closeLightbox() {
  els.lightbox.classList.add('hidden');
  els.lightboxImg.removeAttribute('src');
}

/** Lightbox `Open in Prism`: stage the image and open the same S-Pen Prism straight over it. */
function markUpFromLightbox() {
  const src = els.lightboxMarkup.dataset.markupSrc;
  const name = els.lightboxMarkup.dataset.markupName || '';
  closeLightbox();
  if (src) studio.markUpImage(src, name);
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
  parts.push(`<div class="cockpit-section-title">Waiting for reply (${link.waiting.length})</div>`);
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
              <input class="cockpit-inline-input" type="text" placeholder="Reply…" required>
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

  const authorName = isHumanWho(msg.who) ? humanName() : (state.agents[msg.who]?.name || msg.who);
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
        : `<img src="${agent?.avatarUrl || '/api/avatars/brand'}" alt="">`;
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
  openModal('Post to Link');
  els.modalBody.innerHTML = '<div class="cockpit-empty">Loading Link board…</div>';

  if (!state.cockpit) {
    await loadCockpit({ silent: true });
  }

  const linkData = state.cockpit?.link;
  const boardAgents = (linkData?.agents?.length
    ? linkData.agents
    : Object.values(state.agents).filter((a) => !a.disabled)
  ).filter((a) => a.id !== framerId() && !a.retired);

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
      return `To ${toLabel}:\n\n`;
    }
    const ch = state.activeChannel;
    const authorName = isHumanWho(msg.who) ? humanName() : (state.agents[msg.who]?.name || msg.who);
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
    if (e.key !== 'Escape') return;
    if (!els.lightbox.classList.contains('hidden')) {
      closeLightbox();
    } else if (!els.actionModal.classList.contains('hidden')) {
      closeModal();
    } else if (state.modelsOpen) {
      setModelsOpen(false);
      els.modelsBtn.focus();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.activeId) {
      refreshChannels().catch(() => {});
      syncActiveChannel();
    }
  });
  // Back/forward cache: a cached Floor page must not keep its two SSE sockets open. Chrome allows only 6
  // HTTP/1.1 connections per host, so a few back/forward hops would otherwise starve the live page's loads.
  window.addEventListener('pagehide', () => {
    state.globalEs?.close();
    state.channelEs?.close();
    state.globalEs = null;
    state.channelEs = null;
  });
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    connectGlobalEvents();
    if (state.activeId) {
      connectChannelStream(state.activeId);
      syncActiveChannel();
    }
    refreshChannels().catch(() => {});
  });

  els.toggleNewDm.addEventListener('click', () => {
    const enabled = Object.values(state.agents).filter((a) => !a.disabled);
    if (enabled.length === 1) {
      startNewDm(enabled[0].id);
      return;
    }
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

  els.archiveBtn.addEventListener('click', () => {
    const ch = state.activeChannel;
    if (ch) toggleArchive(ch.id, !ch.archived);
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
  els.closeRoomBtn.addEventListener('click', handleCloseRoom);

  // The Prism: straight in when staged, else The Prism launcher popover
  els.previewBtn.addEventListener('click', () => {
    if (state.modelsOpen) setModelsOpen(false);
    studio.launch(els.previewBtn);
  });

  // Models popover
  els.modelsBtn.addEventListener('click', () => setModelsOpen(!state.modelsOpen));
  els.modelsCloseBtn.addEventListener('click', () => setModelsOpen(false));
  els.modelsPopBody.addEventListener('change', handleModelsChange);
  els.modelsPopBody.addEventListener('click', handleModelsClick);
  if (els.modelsSaveDefault) {
    els.modelsSaveDefault.addEventListener('change', () => {
      if (els.modelsSaveDefault.checked) saveCurrentSeatsAsDefault();
    });
  }

  // PC & Mobile Mic Dictation (built-in Chrome SpeechRecognition, continuous mode, Alt+M shortcut)
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  if (els.micBtn && SpeechRec) {
    els.micBtn.classList.remove('hidden');
    let micRec = null;
    let micBase = '';
    const stopComposerMic = () => {
      els.micBtn.classList.remove('is-listening');
      els.micBtn.setAttribute('aria-pressed', 'false');
      if (micRec) {
        const r = micRec;
        micRec = null;
        try { r.stop(); } catch {}
      }
    };
    const toggleComposerMic = () => {
      if (micRec) { stopComposerMic(); return; }
      try {
        const r = new SpeechRec();
        micRec = r;
        r.lang = navigator.language || 'en-US';
        r.interimResults = true;
        r.continuous = true;
        micBase = els.msgInput.value.trim();
        els.micBtn.classList.add('is-listening');
        els.micBtn.setAttribute('aria-pressed', 'true');
        els.msgInput.focus();
        r.onresult = (ev) => {
          let spoken = '';
          for (let i = 0; i < ev.results.length; i += 1) {
            spoken += ev.results[i][0]?.transcript || '';
          }
          const clean = spoken.trim();
          els.msgInput.value = micBase ? `${micBase} ${clean}` : clean;
          els.msgInput.dispatchEvent(new Event('input', { bubbles: true }));
        };
        r.onerror = (ev) => {
          if (micRec === r) stopComposerMic();
          if (ev?.error && ev.error !== 'no-speech' && ev.error !== 'aborted') {
            showToast(`Mic error: ${ev.error}`);
          }
        };
        r.onend = () => { if (micRec === r) stopComposerMic(); };
        r.start();
      } catch {
        stopComposerMic();
        showToast('Voice dictation unavailable here');
      }
    };
    els.micBtn.addEventListener('click', toggleComposerMic);
    els.composer.addEventListener('submit', stopComposerMic, true);
    document.addEventListener('keydown', (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        toggleComposerMic();
      }
    });
  }
  els.modelsPopover.addEventListener('focusout', () => {
    setTimeout(() => {
      if (state.modelsOpen && state.modelsDirty) renderModelsPopover();
    }, 0);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!state.modelsOpen) return;
    if (els.modelsPopover.contains(e.target) || els.modelsBtn.contains(e.target)) return;
    setModelsOpen(false);
  });
  let resizeFrame = 0;
  window.addEventListener('resize', () => {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      if (state.modelsOpen) positionModelsPopover();
      updateComposerState();
    });
  });

  // Image attach: picker, paste, drag & drop
  els.attachBtn.addEventListener('click', () => {
    if (!state.activeChannel) return;
    els.fileInput.click();
  });
  els.fileInput.addEventListener('change', () => {
    addImageFiles(els.fileInput.files);
    els.fileInput.value = '';
  });
  els.attachTray.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-attach-remove]');
    if (rm) removePendingAttachment(rm.dataset.attachRemove);
  });
  els.msgInput.addEventListener('paste', (e) => {
    const files = imageFilesFrom(e.clipboardData);
    if (!files.length) return;
    // Pure image paste (screenshots): don't also drop a filename/blob into the textbox.
    const hasText = Boolean(e.clipboardData?.getData('text/plain'));
    if (!hasText) e.preventDefault();
    addImageFiles(files, { pasted: true });
  });
  document.addEventListener('paste', (e) => {
    if (e.target === els.msgInput || studio.isOpen()) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (!els.actionModal.classList.contains('hidden')) return;
    const files = imageFilesFrom(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    addImageFiles(files, { pasted: true });
    els.msgInput.focus();
  });
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let dragDepth = 0;
  els.composerWrap.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth += 1;
    els.composerWrap.classList.add('is-dragging');
  });
  els.composerWrap.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  els.composerWrap.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) els.composerWrap.classList.remove('is-dragging');
  });
  els.composerWrap.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    els.composerWrap.classList.remove('is-dragging');
    addImageFiles(imageFilesFrom(e.dataTransfer));
  });
  // A near-miss drop elsewhere must never navigate the PWA away to the raw image.
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });

  // Lightbox
  els.lightboxMarkup.addEventListener('click', (e) => {
    e.stopPropagation();
    markUpFromLightbox();
  });
  els.lightbox.addEventListener('click', (e) => {
    if (e.target !== els.lightboxImg) closeLightbox();
  });

  // Feed scroll tracking: keep the view pinned while late images load.
  els.messages.addEventListener('scroll', () => {
    state.pinnedBottom = isNearBottom();
  }, { passive: true });
  els.messages.addEventListener('load', (e) => {
    if (e.target.tagName === 'IMG' && state.pinnedBottom) scrollToBottom();
  }, true);

  els.messages.addEventListener('click', async (e) => {
    const nextDoorBtn = e.target.closest('[data-next-door-jump]');
    if (nextDoorBtn) {
      openNextDoor(nextDoorBtn.dataset.nextDoorJump);
      return;
    }
    if (e.target.closest('[data-next-door-clear]')) {
      clearNextDoor();
      return;
    }
    if (e.target.closest('[data-open-sidebar]')) {
      setDrawer(true);
      return;
    }

    const previewOpen = e.target.closest('[data-preview-open]');
    if (previewOpen) {
      const msg = state.activeChannel?.messages.find((m) => m.id === previewOpen.dataset.previewOpen);
      if (msg?.preview) studio.openFromMessage(msg.preview);
      return;
    }

    const markUp = e.target.closest('[data-markup-src]');
    if (markUp) {
      studio.markUpImage(markUp.dataset.markupSrc, markUp.dataset.markupName || '');
      return;
    }

    const thumb = e.target.closest('[data-lightbox-src]');
    if (thumb) {
      openLightbox(thumb.dataset.lightboxSrc, thumb.dataset.lightboxAlt || '');
      return;
    }

    const seatStop = e.target.closest('[data-stream-stop]');
    if (seatStop) {
      stopSeat(seatStop.dataset.streamStop);
      return;
    }

    const msgCopy = e.target.closest('[data-msg-copy]');
    if (msgCopy) {
      const msg = state.activeChannel?.messages.find((m) => m.id === msgCopy.dataset.msgCopy);
      if (!msg) return;
      try {
        await copyText(msg.text);
        msgCopy.classList.add('is-copied');
        clearTimeout(msgCopy.__t);
        msgCopy.__t = setTimeout(() => msgCopy.classList.remove('is-copied'), 1500);
      } catch {
        showToast('Copy failed');
      }
      return;
    }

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

    const copyBtn = e.target.closest('.copy-btn');
    if (!copyBtn) return;
    const block = copyBtn.closest('.code-block');
    const code = block?.querySelector('pre code')?.textContent || '';
    try {
      await copyText(code);
      copyBtn.textContent = 'Copied ✓';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
    } catch {
      showToast('Copy failed');
    }
  });
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  wireEvents();
  switchCockpitTab(state.cockpitTab);
  setCockpit(state.cockpitOpen, { persist: false });

  const [cfg, { channels }] = await Promise.all([
    api('/api/config'),
    api('/api/channels'),
  ]);
  state.config = cfg;
  const agents = cfg.agents || [];
  for (const a of agents) state.agents[a.id] = a;
  for (const a of agents) {
    if (!a.disabled) state.selectedRoomMembers.add(a.id);
  }
  const brandTitleEl = document.getElementById('brand-title');
  if (brandTitleEl) brandTitleEl.textContent = cfg.title || 'The Floor';
  const frameTextEl = document.getElementById('room-frame-text');
  const frameLabelEl = document.getElementById('room-frame-label');
  if (cfg.framerId && state.agents[cfg.framerId]) {
    if (frameTextEl) frameTextEl.textContent = `Have ${state.agents[cfg.framerId].name} frame it`;
  } else if (frameLabelEl) {
    frameLabelEl.classList.add('hidden');
  }
  if (els.cockpitBtn) els.cockpitBtn.classList.toggle('hidden', !cfg.cockpit?.enabled);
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
  loadModels({ silent: true });

  const urlParams = new URLSearchParams(window.location.search);
  const requestedId = urlParams.get('channel');
  const requestedRoom = (urlParams.get('room') || '').replace(/^#+/, '').trim().toLowerCase();
  const initial =
    (requestedId && channels.find((c) => c.id === requestedId)) ||
    (requestedRoom && channels.find((c) => c.name.trim().toLowerCase() === requestedRoom)) ||
    channels.find((c) => c.id === state.activeId) ||
    channels.find((c) => !c.archived && framerId() && c.agentId === framerId()) ||
    channels.find((c) => !c.archived) ||
    channels[0];

  if (initial) await selectChannel(initial.id);
  if (cfg.cockpit?.enabled) {
    if (!state.cockpitOpen) loadCockpit({ silent: true });
    setInterval(() => {
      if (!document.hidden) loadCockpit({ silent: true });
    }, 45_000);
  }
}

init().catch((err) => {
  showToast(err.message);
});
