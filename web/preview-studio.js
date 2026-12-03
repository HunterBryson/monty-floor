/*
 * The Floor — The Prism.
 *
 * Full-bleed S-Pen markup over a live local preview (proxied iframe + injected bridge) or a room image.
 *   - Talks to server/preview-bridge.client.js with postMessage: `preview:*` in, `studio:*` out.
 *   - Talks to the Floor API: GET /api/preview/discover, POST|DELETE /api/channels/:id/preview,
 *     POST /api/channels/:id/preview/marks.
 *   - Stage B (two-way): the Floor forwards `preview_marks_status`, `preview_reloaded`, and
 *     `preview_pins_updated` SSE frames into `onPreviewEvent()`, so woken agents' Living Marks pulse amber
 *     → flip emerald ✓, the iframe hot-reloads in place (scroll kept), `A | B` contenders swap, and
 *     `M1 · M2 · M3` pre-flight pins ride along with the page.
 *
 * Web mode keeps the ink overlay `pointer-events: none` so the iframe gets every touch/pen/mouse event;
 * the bridge decides what marks and streams coordinates back:
 *   - `browse` (default, nothing lit): fingers + mouse scroll / pinch / click natively; the S Pen still marks.
 *   - `mark`  (▢ Mark lit): tap = pin, drag = box, for finger / mouse / pen alike.
 *   - `arrow` (↗ Arrow lit): drag A → B.
 * Every iframe coordinate is mapped `x * scale + offX`, `y * scale + offY` into stage pixels.
 */

const COLORS = { lime: '#c3e04a', red: '#ed4245', green: '#23a55a' };
const VIEWPORTS = { desktop: 1440, phone: 412 };
const INTENT_CHIPS = { cut: 'CUT', keep: 'LOCK', move: 'MOVE', note: 'NOTE' };
const MODES = ['browse', 'mark', 'arrow'];
const TAP_SLOP = 14; // screen px of travel: below = tap (pin), at or above = drag (box / arrow)
const MAX_MARKS = 30;
const MAX_POINTS = 240;
const SVG_NS = 'http://www.w3.org/2000/svg';
const LS_VIEWPORT = 'mf_ps_viewport';
const LS_KBD = 'mf_ps_kbd';
const LS_CUE = 'mf_ps_cue_seen';
const REV_PARAM = '_prismRev';
const AMBER = '#f2a84b';
const EMERALD = '#23a55a';

/* ---------- Small pure helpers (shared with the Floor feed renderers) ---------- */

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const r1 = (n) => Math.round(n * 10) / 10;
const fmt = (n) => (Math.round(n * 10) / 10).toString();

/** Drop every `_prismRev=<n>` hot-reload cache-buster, leaving the rest of the URL byte-for-byte intact. */
export function stripRev(url) {
  const s = String(url || '');
  if (!s.includes(REV_PARAM)) return s;
  return s
    .replace(/([?&])_prismRev=[^&#]*/g, '$1')
    .replace(/\?&+/, '?')
    .replace(/&&+/g, '&')
    .replace(/[?&]+(#|$)/, '$1');
}

/** Set (never duplicate) `_prismRev=<rev>` on a proxy URL, keeping any hash last. */
export function withRev(url, rev) {
  const clean = stripRev(url);
  if (!(Number(rev) > 1)) return clean;
  const i = clean.indexOf('#');
  const head = i < 0 ? clean : clean.slice(0, i);
  const hash = i < 0 ? '' : clean.slice(i);
  return `${head}${head.includes('?') ? '&' : '?'}${REV_PARAM}=${Number(rev)}${hash}`;
}

const pageKey = (url) => stripRev(url).split('#')[0];

/** `/day?d=mon` for a proxy URL (`/__preview/<id>/day?d=mon`), an upstream URL, or a bare route. */
function routeOf(url) {
  const s = stripRev(url);
  if (!s) return '';
  try {
    const u = new URL(s, location.origin);
    const m = u.pathname.match(/^\/__preview\/[^/]+(\/.*)?$/);
    return `${m ? (m[1] || '/') : u.pathname}${u.search}`;
  } catch {
    return s.split('#')[0];
  }
}

/** Same intent rules as server/preview-marks.mjs. */
export function markIntent(mark) {
  if (mark.kind === 'arrow') return 'move';
  if (mark.color === 'red') return 'cut';
  if (mark.color === 'green') return 'keep';
  return 'note';
}

function viewportText(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  const dims = v.width && v.height ? `${v.width}×${v.height}` : (v.width ? `${v.width}px` : '');
  return [dims, v.label].filter(Boolean).join(' · ');
}

function hostLabel(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname !== '/' ? u.pathname : ''}`;
  } catch {
    return '';
  }
}

/** Crisp geometric prism: one ray in, three refracted rays out. */
export const PRISM_ICON = '<svg class="prism-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.6 20.4 18.6H3.6z"/><path d="M1.2 13.4 7.9 11.3" opacity=".75"/><path d="M16.4 11.6 22.8 9.2" opacity=".95"/><path d="M16.9 12.9 22.8 13.1" opacity=".7"/><path d="M17.3 14.2 22.2 17" opacity=".45"/></svg>';

const isAttachmentUrl = (u) => typeof u === 'string' && u.startsWith('/api/attachments/');

/** `Open in Prism` card for a message that staged a preview (`msg.preview`). */
export function previewCardHtml(msg) {
  const p = msg?.preview;
  if (!p || typeof p !== 'object') return '';
  const isImage = p.kind === 'image';
  const ab = !isImage && p.contenderB ? p.contenderB : null;
  let sub = isImage ? 'Image · ready to mark up' : `${hostLabel(p.url) || 'Local preview'} · live`;
  if (ab) sub = `A ${hostLabel(p.url) || 'Take A'} | B ${hostLabel(ab.url) || 'Take B'}`;
  const title = ab ? `${p.title || 'Take A'} vs ${ab.title || 'Take B'}` : (p.title || 'Live preview');
  return `
    <div class="msg-preview-card${isImage ? ' is-image' : ''}${ab ? ' is-ab' : ''}">
      <span class="mpc-icon">${PRISM_ICON}</span>
      <span class="mpc-meta">
        <span class="mpc-eyebrow">The Prism${ab ? ' · A | B' : ''}</span>
        <span class="mpc-title">${esc(title)}</span>
        <span class="mpc-sub">${esc(sub)}</span>
      </span>
      <button type="button" class="mpc-open" data-preview-open="${esc(msg.id)}" aria-label="Open in Prism: ${esc(title)}">Open in Prism</button>
    </div>`;
}

/** Attachment URLs the markup card already shows as labelled 2x shots (so the generic grid skips them). */
export function markupCaptureUrls(markup) {
  const cap = markup && typeof markup === 'object' ? markup.capture : null;
  const urls = new Set();
  if (!cap || typeof cap !== 'object') return urls;
  for (const a of Array.isArray(cap.annotated) ? cap.annotated : []) if (isAttachmentUrl(a?.url)) urls.add(a.url);
  for (const c of Array.isArray(cap.crops) ? cap.crops : []) if (isAttachmentUrl(c?.url)) urls.add(c.url);
  return urls;
}

function captureStripHtml(markup, remix) {
  const cap = markup.capture;
  if (!cap || typeof cap !== 'object') return '';
  const shots = (Array.isArray(cap.annotated) ? cap.annotated : []).filter((a) => isAttachmentUrl(a?.url));
  const crops = (Array.isArray(cap.crops) ? cap.crops : []).filter((c) => isAttachmentUrl(c?.url));
  if (!shots.length && !crops.length) return '';
  const take = (c) => (remix ? ` · Take ${c === 'B' ? 'B' : 'A'}` : '');
  const shotHtml = shots.map((a) => {
    const alt = `Annotated 2x${take(a.contender)}`;
    return `<button type="button" class="mcap-thumb is-shot" data-lightbox-src="${esc(a.url)}" data-lightbox-alt="${esc(alt)}" title="${esc(alt)}">
      <img src="${esc(a.url)}" alt="${esc(alt)}" loading="lazy" decoding="async"><span class="mcap-tag">2x${remix ? ` · ${a.contender === 'B' ? 'B' : 'A'}` : ''}</span></button>`;
  }).join('');
  const cropHtml = crops.map((c) => {
    const alt = `Close-up #${c.num} · 2x${take(c.contender)}`;
    return `<button type="button" class="mcap-thumb is-crop" data-lightbox-src="${esc(c.url)}" data-lightbox-alt="${esc(alt)}" title="${esc(alt)}">
      <img src="${esc(c.url)}" alt="${esc(alt)}" loading="lazy" decoding="async"><span class="mcap-tag">#${esc(c.num)}${remix ? ` · ${c.contender === 'B' ? 'B' : 'A'}` : ''}</span></button>`;
  }).join('');
  return `<div class="msg-capture" aria-label="2x captures">${shotHtml}${cropHtml}</div>`;
}

function pinRepliesHtml(replies) {
  if (!replies.length) return '';
  return `<div class="msg-pin-replies">${replies.map((r) => `
    <div class="mpr-row">
      <span class="mpr-pin">${esc(r.label || 'Pin')} ✓</span>
      <span class="mpr-body">${r.note ? `<span class="mpr-q">${esc(snippet(r.note, 120))}</span>` : ''}<span class="mpr-a">${esc(r.reply || '')}</span></span>
    </div>`).join('')}</div>`;
}

/** Visual summary for a markup drop (`msg.markup`): Take A/B chips, 2x shots + close-ups, pin replies. */
export function markupSummaryHtml(markup) {
  if (!markup || typeof markup !== 'object') return '';
  const marks = Array.isArray(markup.marks) ? markup.marks : [];
  const replies = (Array.isArray(markup.pinReplies) ? markup.pinReplies : []).filter((r) => r && r.reply);
  const count = Number(markup.count) || marks.length;
  const vp = viewportText(markup.viewport);
  const remix = marks.some((m) => m.contender === 'B');
  const chip = (m, i) => {
    const intent = INTENT_CHIPS[m.intent] ? m.intent : markIntent(m);
    const tip = m.note ? ` title="${esc(m.note)}"` : '';
    return `<span class="mk-chip is-${intent}"${tip}>#${esc(m.n || i + 1)} ${INTENT_CHIPS[intent]}</span>`;
  };
  let chips = '';
  if (remix) {
    for (const take of ['A', 'B']) {
      const group = marks.map((m, i) => ({ m, i })).filter(({ m }) => (m.contender === 'B' ? 'B' : 'A') === take);
      if (group.length) chips += `<span class="mk-take is-${take.toLowerCase()}">Take ${take}</span>${group.map(({ m, i }) => chip(m, i)).join('')}`;
    }
  } else {
    chips = marks.map(chip).join('');
  }
  const countBits = [];
  if (count || !replies.length) countBits.push(`${count} mark${count === 1 ? '' : 's'}`);
  if (replies.length) countBits.push(`${replies.length} pin repl${replies.length === 1 ? 'y' : 'ies'}`);
  const warn = markup.captureWarning
    ? `<div class="msg-markup-warn" title="${esc(markup.captureWarning)}">2x capture skipped · ${esc(snippet(markup.captureWarning, 80))}</div>`
    : '';
  return `
    <div class="msg-markup">
      <div class="msg-markup-head">
        <span class="msg-markup-icon" aria-hidden="true">${PRISM_ICON}</span>
        <span class="msg-markup-title">${esc(markup.previewTitle || 'Live preview')}</span>
        ${remix ? '<span class="msg-markup-pill is-ab">A | B remix</span>' : ''}
        ${vp ? `<span class="msg-markup-pill">${esc(vp)}</span>` : ''}
        <span class="msg-markup-count">${countBits.join(' · ')}</span>
      </div>
      ${chips ? `<div class="msg-markup-chips">${chips}</div>` : ''}
      ${captureStripHtml(markup, remix)}
      ${warn}
      ${pinRepliesHtml(replies)}
    </div>`;
}

/* ---------- Geometry ---------- */

function smoothPath(pts) {
  if (!pts.length) return '';
  const p0 = pts[0];
  if (pts.length === 1) return `M${fmt(p0.x)} ${fmt(p0.y)}l0.01 0`;
  let d = `M${fmt(p0.x)} ${fmt(p0.y)}`;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    d += `Q${fmt(a.x)} ${fmt(a.y)} ${fmt((a.x + b.x) / 2)} ${fmt((a.y + b.y) / 2)}`;
  }
  const last = pts[pts.length - 1];
  return `${d}L${fmt(last.x)} ${fmt(last.y)}`;
}

function arrowHeadPath(pts, size) {
  if (pts.length < 2) return '';
  const tip = pts[pts.length - 1];
  let base = pts[0];
  for (let i = pts.length - 2; i >= 0; i -= 1) {
    if (Math.hypot(tip.x - pts[i].x, tip.y - pts[i].y) >= size) {
      base = pts[i];
      break;
    }
  }
  const ang = Math.atan2(tip.y - base.y, tip.x - base.x);
  const a1 = ang + Math.PI - 0.46;
  const a2 = ang + Math.PI + 0.46;
  return `M${fmt(tip.x)} ${fmt(tip.y)}L${fmt(tip.x + size * Math.cos(a1))} ${fmt(tip.y + size * Math.sin(a1))}` +
    `L${fmt(tip.x + size * Math.cos(a2))} ${fmt(tip.y + size * Math.sin(a2))}Z`;
}

function bboxOf(pts) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

/** Where the `#n` badge sits for a mark, given its points (any coordinate space, `unit` = pin offset). */
function badgeAnchor(kind, pts, unit = 1) {
  if (!pts.length) return null;
  if (kind === 'arrow') return { x: pts[0].x, y: pts[0].y };
  if (kind === 'pin') return { x: pts[0].x + 15 * unit, y: pts[0].y - 15 * unit };
  const b = bboxOf(pts); // box / legacy circle: top-right corner
  return { x: b.maxX, y: b.minY };
}

/** Two opposite corners -> `{ left, top, width, height }`. */
function cornerRect(a, b) {
  return {
    left: Math.min(a.x, b.x),
    top: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

function setRect(node, r, min = 1) {
  node.setAttribute('x', fmt(r.left));
  node.setAttribute('y', fmt(r.top));
  node.setAttribute('width', fmt(Math.max(min, r.width)));
  node.setAttribute('height', fmt(Math.max(min, r.height)));
}

function downsample(points) {
  if (points.length <= MAX_POINTS) return points;
  const step = points.length / (MAX_POINTS - 1);
  const out = [];
  for (let i = 0; i < MAX_POINTS - 1; i += 1) out.push(points[Math.floor(i * step)]);
  out.push(points[points.length - 1]);
  return out;
}

function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

/** Whisper label for the hover pill: `button.cta-install`, `section#pricing`. */
function domLabel(dom) {
  if (!dom) return '';
  if (dom.id) return `${dom.tag || ''}#${dom.id}`;
  const cls = Array.isArray(dom.classes) && dom.classes.length ? `.${dom.classes[0]}` : '';
  return `${dom.tag || 'element'}${cls}`;
}

function snippet(text, max = 42) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/* ---------- Studio ---------- */

export function createPreviewStudio({ api, toast, getChannel, getAgents, onChannel }) {
  const $ = (id) => document.getElementById(id);
  const el = {
    app: $('app'),
    root: $('preview-studio'),
    topbar: document.querySelector('#preview-studio .ps-topbar'),
    closeBtn: $('ps-close'),
    titleBtn: $('ps-title'),
    titleText: $('ps-title-text'),
    viewportSeg: $('ps-viewport'),
    fsBtn: $('ps-fs'),
    undoBtn: $('ps-undo'),
    sendBtn: $('ps-send'),
    sendLabel: $('ps-send-label'),
    sendMenu: $('ps-send-menu'),
    stage: $('ps-stage'),
    frame: $('ps-frame'),
    iframe: $('ps-iframe'),
    image: $('ps-image'),
    capture: $('ps-capture'),
    clipRect: $('ps-clip-rect'),
    marksLayer: $('ps-marks'),
    liveGlow: $('ps-live-glow'),
    live: $('ps-live'),
    liveHead: $('ps-live-head'),
    liveBox: $('ps-live-box'),
    liveBoxGlow: $('ps-live-box-glow'),
    hover: $('hover-box'),
    hoverLabel: $('ps-hover-label'),
    badges: $('ps-badges'),
    status: $('ps-status'),
    cue: $('ps-cue'),
    note: $('ps-note'),
    noteTitle: $('ps-note-title'),
    noteDel: $('ps-note-del'),
    noteSub: $('ps-note-sub'),
    noteInput: $('ps-note-input'),
    noteMic: $('ps-note-mic'),
    noteKbd: $('ps-note-kbd'),
    capsule: $('ps-capsule'),
    hideBtn: $('ps-hide'),
    showBtn: $('ps-show'),
    showCount: $('ps-show-count'),
    launcher: $('preview-launcher'),
    launchBody: $('pv-launch-body'),
    launchRefresh: $('pv-launch-refresh'),
    launchClose: $('pv-launch-close'),
    launchForm: $('pv-launch-form'),
    launchUrl: $('pv-launch-url'),
    launchUrlB: $('pv-launch-url-b'),
    launchCompare: $('pv-compare'),
    launchCompareToggle: $('pv-compare-toggle'),
    launchTakeA: $('pv-take-a'),
    subbar: $('ps-subbar'),
    abSeg: $('ps-ab'),
    abLabelA: $('ps-ab-label-a'),
    abLabelB: $('ps-ab-label-b'),
    pinsToggle: $('ps-pins-toggle'),
    beforeBtn: $('ps-before-btn'),
    before: $('ps-before'),
    beforeImg: $('ps-before-img'),
    pins: $('ps-pins'),
    livePill: $('ps-live-pill'),
    card: $('ps-card'),
    cardChip: $('ps-card-chip'),
    cardTitle: $('ps-card-title'),
    cardStep: $('ps-card-step'),
    cardClose: $('ps-card-close'),
    cardBody: $('ps-card-body'),
    cardRow: $('ps-card-row'),
    cardInput: $('ps-card-input'),
    cardMic: $('ps-card-mic'),
    cardKbd: $('ps-card-kbd'),
    cardActions: $('ps-card-actions'),
  };

  const coarse = window.matchMedia('(pointer: coarse)').matches;
  const storedVp = localStorage.getItem(LS_VIEWPORT);

  const S = {
    open: false,
    channelId: null,
    preview: null,
    mode: 'browse', // ALWAYS browse on open: nothing lit, fingers scroll natively
    color: 'lime',
    barHidden: false,
    sentScale: 0,
    viewport: VIEWPORTS[storedVp] ? storedVp : (window.innerWidth >= 900 ? 'desktop' : 'phone'),
    // Coarse pointer starts Bluetooth-keyboard friendly (no soft keyboard) unless you flipped ⌨ on.
    kbd: coarse ? (localStorage.getItem(LS_KBD) === 'text' ? 'text' : 'none') : 'text',
    marks: [],
    stash: new Map(),
    layout: { scale: 1, offX: 0, offY: 0, w: 0, h: 0, dispW: 0, dispH: 0, lw: 0, lh: 0 },
    page: { url: '', route: '', scrollX: 0, scrollY: 0, innerW: 0, innerH: 0 },
    image: { nw: 0, nh: 0 },
    ready: false,
    anchorRects: {},
    drawing: null,
    noteId: null,
    menuOpen: false,
    sending: false,
    views: new Map(),
    nodes: new Map(),
    readyTimer: 0,
    cueTimer: 0,
    paintRaf: 0,
    liveRaf: 0,
    // Stage B
    contender: 'A', // active take; every new mark is tagged with it when a contender B is staged
    pinReplies: new Map(), // pinId -> { id, label, reply } (drafts, counted in Send (N))
    pageUrlBy: { A: '', B: '' }, // last page each take showed (A | B swaps return to the same route)
    scrollBy: { A: null, B: null },
    docH: 0,
    loadedRev: 1,
    restore: null, // { x, y, ratio, until, n } scroll to re-apply on the next preview:ready(s)
    pendingPin: null, // pin to glide to once a cross-route navigation is ready
    peek: false, // Before overlay showing
    peekHeld: false, // held by Space
    pinsHidden: false, // you can 1-tap hide/show M1·M2·M3 pins without losing them
    card: null, // { type: 'pin' | 'living', id }
    sendPhase: '', // '' | 'capture' | 'send'
    liveFlash: null, // { text, until } transient pill line (e.g. "Agent finished")
  };

  // Survive open/close within the session: sent-mark geometry (living marks) + your dismissed ✓s.
  const livingGeo = new Map(); // mark id -> local mark (pts, dom, contender…)
  const dismissed = new Set(); // `${messageId}:${num}`

  const L = { open: false, anchor: null, seq: 0, loading: false, targets: null, error: null, compare: false };
  let idSeq = 0;

  const isWeb = () => S.preview?.kind === 'web';
  const isImage = () => S.preview?.kind === 'image';
  const hasB = () => Boolean(isWeb() && S.preview?.contenderB?.proxyUrl);
  const takeOf = (x) => (x?.contender === 'B' ? 'B' : 'A');
  const onTake = (x) => !hasB() || takeOf(x) === S.contender;
  /** Proxy target id the bridge in the active iframe answers to (Take B has its own registration). */
  const activeTargetId = () => (S.contender === 'B' && hasB() ? S.preview.contenderB.id : S.preview?.id);
  const takeProxy = (c) => (c === 'B' && hasB() ? S.preview.contenderB.proxyUrl : S.preview?.proxyUrl);
  const agentName = (id) => (getAgents() || {})[id]?.name || (id ? id.charAt(0).toUpperCase() + id.slice(1) : 'Agent');
  const pinReplyCount = () => S.pinReplies.size;
  const sendCount = () => S.marks.length + pinReplyCount();

  /** The channel the studio session belongs to (null if you somehow switched underneath it). */
  function channel() {
    const ch = getChannel();
    if (!ch) return null;
    return !S.open || !S.channelId || ch.id === S.channelId ? ch : null;
  }

  /* ----- iframe messaging ----- */

  function post(msg) {
    if (!isWeb()) return;
    try {
      el.iframe.contentWindow?.postMessage({ ...msg, targetId: activeTargetId() }, location.origin);
    } catch {
      // Frame is mid-navigation; the next preview:ready re-syncs config + anchors.
    }
  }

  /** Mode + scale: the bridge turns the 14 *screen* px tap slop into iframe px with `scale`. */
  function sendConfig() {
    S.sentScale = S.layout.scale || 1;
    post({ type: 'studio:config', mode: S.mode, color: S.color, scale: S.sentScale });
  }

  function anchorFor(id, dom, fallback) {
    return {
      id,
      selector: dom.selector || '',
      textExact: dom.quote?.exact || dom.text || '',
      fallbackPageRect: dom.pageRect || fallback || null,
    };
  }

  /* ----- Stage B data: living marks + pre-flight pins (both filtered to the active take) ----- */

  const livingKey = (lm) => `${S.preview?.livingMarksMessageId || ''}:${lm.num}`;

  /** Server living marks you hasn't cleared (every take). */
  function livingList() {
    const list = Array.isArray(S.preview?.livingMarks) ? S.preview.livingMarks : [];
    return list.filter((lm) => lm && !dismissed.has(livingKey(lm)));
  }

  const livingViews = new Map(); // mark id -> drawable `L:<id>` mark

  /** Drawable living marks on this take: the sent geometry, else the element its selector names. */
  function livingEntries() {
    const drafts = new Set(S.marks.map((m) => m.id));
    const out = [];
    for (const lm of livingList()) {
      if (!onTake(lm) || drafts.has(lm.id)) continue;
      let view = livingViews.get(lm.id);
      if (!view) {
        const g = livingGeo.get(lm.id);
        if (g) view = { ...g, id: `L:${lm.id}` };
        else if (isWeb() && lm.intent !== 'move' && lm.label && !lm.label.includes(' → ')) {
          view = { id: `L:${lm.id}`, kind: 'box', selectorOnly: true, dom: { selector: lm.label, text: '' }, pts: [] };
        }
        if (view) livingViews.set(lm.id, view);
      }
      if (view) out.push({ mark: view, lm });
    }
    return out;
  }

  /** Forget geometry for marks the server no longer tracks (a newer drop replaced them). */
  function pruneLiving() {
    const ids = new Set(livingList().map((lm) => lm.id));
    for (const id of livingViews.keys()) if (!ids.has(id)) livingViews.delete(id);
  }

  function pinList() {
    const pins = isWeb() && Array.isArray(S.preview?.preflightPins) ? S.preview.preflightPins : [];
    return pins.filter((p) => p && onTake(p));
  }

  function pinOnPage(pin) {
    if (!pin.pageUrl) return true;
    const here = routeOf(S.page.url);
    return !here || routeOf(pin.pageUrl) === here;
  }

  function pinAnchor(pin) {
    const fallback = pin.rect || (typeof pin.scrollY === 'number' ? { left: 24, top: pin.scrollY + 24, width: 0, height: 0 } : null);
    return { id: `P:${pin.id}`, selector: pin.selector || '', textExact: pin.textExact || '', fallbackPageRect: fallback };
  }

  function sendAnchors() {
    if (!isWeb()) return;
    const here = pageKey(S.page.url);
    const anchors = [];
    const add = (m) => {
      if (here && m.pageUrl && pageKey(m.pageUrl) !== here) return;
      if (m.dom) anchors.push(anchorFor(m.id, m.dom, m.pageRect));
      if (m.targetDom) anchors.push(anchorFor(`${m.id}:b`, m.targetDom, null));
    };
    for (const m of S.marks) if (onTake(m)) add(m);
    for (const { mark } of livingEntries()) add(mark);
    for (const pin of pinList()) if (pinOnPage(pin)) anchors.push(pinAnchor(pin));
    S.anchorsSentAt = performance.now();
    post({ type: 'studio:anchors', anchors });
  }

  /* ----- layout: true 1440 / 412 scaling ----- */

  function setClip(x, y, w, h) {
    el.clipRect.setAttribute('x', fmt(x));
    el.clipRect.setAttribute('y', fmt(y));
    el.clipRect.setAttribute('width', fmt(Math.max(0, w)));
    el.clipRect.setAttribute('height', fmt(Math.max(0, h)));
  }

  function layout() {
    const sw = el.stage.clientWidth;
    const sh = el.stage.clientHeight;
    if (!sw || !sh || !S.preview) return;
    const lay = S.layout;
    lay.w = sw;
    lay.h = sh;

    if (isImage()) {
      const pad = sw < 600 ? 8 : 20;
      const bottom = S.barHidden ? pad : el.capsule.offsetHeight + 24;
      const aw = Math.max(40, sw - pad * 2);
      const ah = Math.max(40, sh - pad - bottom);
      Object.assign(el.image.style, { left: `${pad}px`, top: `${pad}px`, width: `${aw}px`, height: `${ah}px` });
      const { nw, nh } = S.image;
      if (!nw || !nh) return;
      // Mirror `object-fit: contain` exactly so ink maps onto image pixels.
      const scale = Math.min(aw / nw, ah / nh);
      Object.assign(lay, {
        scale,
        offX: pad + (aw - nw * scale) / 2,
        offY: pad + (ah - nh * scale) / 2,
        dispW: nw * scale,
        dispH: nh * scale,
        lw: nw,
        lh: nh,
      });
      setClip(lay.offX, lay.offY, lay.dispW, lay.dispH);
      return;
    }

    // Smart orientation auto-fit on coarse touch phones:
    // Twisting a phone sideways into short landscape auto-flips to 1440px edge-to-edge
    // so mobile headers/navs never crush the preview into a tiny 230px keyhole.
    const isShortLandscape = coarse && sw > sh && sh < 520;
    const oriKey = isShortLandscape ? 'land' : (coarse && sh >= sw ? 'port' : 'desk');
    if (S.lastOri && S.lastOri !== oriKey && coarse) {
      const nextVp = isShortLandscape ? 'desktop' : 'phone';
      if (S.viewport !== nextVp) {
        S.viewport = nextVp;
        syncChrome();
      }
    }
    S.lastOri = oriKey;

    const lw = VIEWPORTS[S.viewport];
    const minVirtualH = S.viewport === 'phone' && sh < 520 ? 720 : 0;
    const scale = minVirtualH
      ? Math.min(1, sw / lw, sh / minVirtualH)
      : Math.min(1, sw / lw);
    const framed = sw >= lw * scale + 32;
    const margin = framed && S.viewport === 'phone' ? 8 : 0;
    const dispW = Math.round(lw * scale);
    const dispH = sh - margin * 2;
    Object.assign(lay, {
      scale,
      offX: Math.round((sw - dispW) / 2),
      offY: margin,
      dispW,
      dispH,
      lw,
      lh: Math.ceil(dispH / scale),
    });
    el.frame.classList.toggle('is-framed', framed);
    el.frame.classList.toggle('is-phone', S.viewport === 'phone');
    Object.assign(el.frame.style, { left: `${lay.offX}px`, top: `${lay.offY}px`, width: `${dispW}px`, height: `${dispH}px` });
    Object.assign(el.iframe.style, {
      width: `${lw}px`,
      height: `${lay.lh}px`,
      transform: scale === 1 ? 'none' : `scale(${scale})`,
    });
    setClip(lay.offX, lay.offY, dispW, dispH);
    if (S.ready && Math.abs(scale - S.sentScale) > 0.001) sendConfig();
  }

  /** iframe-viewport (web) or natural-image (image) coordinates -> stage pixels. */
  function toStage(x, y) {
    const { scale, offX, offY } = S.layout;
    return { x: x * scale + offX, y: y * scale + offY };
  }

  function inFrame(p, slack = 0) {
    const { offX, offY, dispW, dispH } = S.layout;
    return p.x >= offX - slack && p.x <= offX + dispW + slack && p.y >= offY - slack && p.y <= offY + dispH + slack;
  }

  /* ----- marks ----- */

  function relTo(rect, x, y) {
    if (!rect) return null;
    return { rx: (x - rect.left) / Math.max(rect.width || 0, 1), ry: (y - rect.top) / Math.max(rect.height || 0, 1) };
  }

  /**
   * `points` are page coordinates (web) or natural-image px (image). Web points also keep element-relative
   * offsets (`(px - rect.left) / rect.width`) so the ink stays glued to the live element as it scrolls/reflows.
   */
  function addMark({ kind, color, dom = null, targetDom = null, pageUrl = '', route = '', scrollX = 0, scrollY = 0, rect = null, pageRect = null, points }) {
    if (S.marks.length >= MAX_MARKS) {
      toast(`${MAX_MARKS} marks max per drop — send these first`);
      return null;
    }
    const web = isWeb();
    const pts = downsample(points).map((p) => {
      const out = { x: Math.round(p.x), y: Math.round(p.y) };
      if (web) {
        const a = relTo(dom?.pageRect, p.x, p.y);
        if (a) Object.assign(out, a);
        const b = kind === 'arrow' ? relTo(targetDom?.pageRect, p.x, p.y) : null;
        if (b) Object.assign(out, { bx: b.rx, by: b.ry });
      }
      return out;
    });
    idSeq += 1;
    const mark = {
      id: `m${Date.now().toString(36)}${idSeq}`,
      kind,
      color: COLORS[color] ? color : 'lime',
      note: '',
      dom,
      targetDom,
      pageUrl,
      route,
      scrollX: Math.round(scrollX || 0),
      scrollY: Math.round(scrollY || 0),
      rect,
      pageRect,
      pts,
    };
    if (hasB()) mark.contender = S.contender;
    S.marks.push(mark);
    sendAnchors();
    paintNow();
    syncChrome();
    openNote(mark.id);
    return mark;
  }

  function deleteMark(id) {
    const idx = S.marks.findIndex((m) => m.id === id);
    if (idx < 0) return;
    if (S.noteId === id) {
      S.noteId = null;
      el.note.classList.add('hidden');
    }
    S.marks.splice(idx, 1);
    sendAnchors();
    paintNow();
    syncChrome();
  }

  /** ↶ Undo removes the newest draft on the take you is looking at. */
  function undo() {
    if (S.drawing) return;
    for (let i = S.marks.length - 1; i >= 0; i -= 1) {
      if (onTake(S.marks[i])) {
        deleteMark(S.marks[i].id);
        return;
      }
    }
  }

  const HIDDEN_VIEW = { pts: [], visible: false, badge: null };

  /** Stage-space view of a mark: points, visibility, badge spot. */
  function markView(mark) {
    if (isImage()) {
      const pts = mark.pts.map((p) => toStage(p.x, p.y));
      return { pts, visible: true, badge: badgeAnchor(mark.kind, pts) };
    }
    // Mid-navigation (hot reload, A | B swap) nothing is drawn until the new page reports in.
    if (!S.ready) return HIDDEN_VIEW;
    if (mark.pageUrl && S.page.url && pageKey(mark.pageUrl) !== pageKey(S.page.url)) return HIDDEN_VIEW;
    if (mark.selectorOnly) {
      const r = S.anchorRects[mark.id];
      if (!r || !r.found) return HIDDEN_VIEW;
      const pts = [toStage(r.left, r.top), toStage(r.left + r.width, r.top + r.height)];
      return { pts, visible: Boolean(r.inView), badge: badgeAnchor('box', pts) };
    }
    const ra = S.anchorRects[mark.id];
    const rb = S.anchorRects[`${mark.id}:b`];
    const fromRel = (r, rx, ry) => ({ x: r.left + rx * Math.max(r.width, 1), y: r.top + ry * Math.max(r.height, 1) });
    const unanchored = (p) => ({ x: p.x - S.page.scrollX, y: p.y - S.page.scrollY });
    let pts;
    if (mark.kind === 'arrow' && (ra || rb)) {
      // Tail glued to A, tip glued to B; the hand-drawn stroke rides along via a similarity transform.
      const p0 = mark.pts[0];
      const pn = mark.pts[mark.pts.length - 1];
      const s1 = ra && p0.rx !== undefined ? fromRel(ra, p0.rx, p0.ry) : unanchored(p0);
      let e1 = unanchored(pn);
      if (rb && pn.bx !== undefined) e1 = fromRel(rb, pn.bx, pn.by);
      else if (ra && pn.rx !== undefined) e1 = fromRel(ra, pn.rx, pn.ry);
      const v0x = pn.x - p0.x;
      const v0y = pn.y - p0.y;
      const v1x = e1.x - s1.x;
      const v1y = e1.y - s1.y;
      const len = v0x * v0x + v0y * v0y;
      const kr = len > 1 ? (v1x * v0x + v1y * v0y) / len : 1;
      const ki = len > 1 ? (v1y * v0x - v1x * v0y) / len : 0;
      pts = mark.pts.map((p) => {
        const dx = p.x - p0.x;
        const dy = p.y - p0.y;
        return toStage(s1.x + kr * dx - ki * dy, s1.y + ki * dx + kr * dy);
      });
    } else {
      pts = mark.pts.map((p) => {
        const q = ra && p.rx !== undefined ? fromRel(ra, p.rx, p.ry) : unanchored(p);
        return toStage(q.x, q.y);
      });
    }
    let visible;
    if (ra || rb) {
      visible = Boolean(ra?.inView || rb?.inView);
    } else {
      const b = bboxOf(pts);
      visible = inFrame({ x: b.minX, y: b.minY }, 4) || inFrame({ x: b.maxX, y: b.maxY }, 4);
    }
    return { pts, visible, badge: badgeAnchor(mark.kind, pts) };
  }

  /** Living marks paint in `currentColor` so CSS flips them amber (working) → emerald ✓ (resolved). */
  function buildNodes(mark, lm = null) {
    const color = lm ? 'currentColor' : COLORS[mark.color];
    const g = svg('g', { class: `ps-mark is-${mark.kind}${lm ? ' is-living' : ''}`, 'data-mark': mark.id });
    let glow = null;
    let path = null;
    let head = null;
    let ring = null;
    let dot = null;
    let box = null;
    let boxGlow = null;
    if (mark.kind === 'box') {
      boxGlow = svg('rect', { class: 'ps-box-glow', rx: '6', stroke: color });
      box = svg('rect', { class: 'ps-box', rx: '6', stroke: color });
      g.append(boxGlow, box);
    } else if (mark.kind !== 'pin') {
      glow = svg('path', { class: 'ps-path-glow', stroke: color });
      path = svg('path', { class: 'ps-path', stroke: color });
      g.append(glow, path);
    }
    if (mark.kind === 'arrow') {
      head = svg('path', { class: 'ps-head', fill: color });
      g.append(head);
    } else if (mark.kind === 'pin') {
      ring = svg('circle', { class: 'ps-pin', r: '9', stroke: color });
      dot = svg('circle', { class: 'ps-pin-dot', r: '3', fill: color });
      g.append(ring, dot);
    }
    el.marksLayer.append(g);
    const badge = document.createElement('div');
    badge.dataset.mark = mark.id;
    if (lm) {
      badge.className = `ps-badge is-living is-kind-${mark.kind}`;
      badge.dataset.living = lm.id;
      badge.innerHTML = '<button type="button" class="ps-badge-num" data-living-open></button>';
    } else {
      badge.className = `ps-badge is-${mark.color} is-kind-${mark.kind}`;
      badge.innerHTML = '<button type="button" class="ps-badge-num" data-badge-open></button><button type="button" class="ps-badge-x" data-badge-del aria-label="Delete mark">×</button>';
    }
    el.badges.append(badge);
    const fresh = !lm && !mark.shown;
    mark.shown = true;
    const nodes = { g, glow, path, head, ring, dot, box, boxGlow, badge, num: badge.firstElementChild, fresh, sig: `${mark.kind}|${lm ? 'L' : 'D'}`, status: '' };
    S.nodes.set(mark.id, nodes);
    return nodes;
  }

  /**
   * Horizontal nudge that keeps a `#n ×` badge fully inside the frame (a pin at the right edge would
   * otherwise push its × off-screen). Mirrors the CSS offsets: margin-left -14/-16px, boxes right-aligned.
   */
  function badgeNudge(mark, nodes, b) {
    if (!nodes.bw) nodes.bw = nodes.badge.offsetWidth || 0;
    const bw = nodes.bw;
    if (!bw) return 0;
    const left = mark.kind === 'box' ? b.x - 4 - bw : b.x - (coarse ? 16 : 14);
    const lo = S.layout.offX + 2;
    const hi = S.layout.offX + S.layout.dispW - bw - 2;
    if (hi < lo) return 0;
    return clamp(left, lo, hi) - left;
  }

  function paintNow() {
    if (S.paintRaf) {
      cancelAnimationFrame(S.paintRaf);
      S.paintRaf = 0;
    }
    paint();
  }

  function schedulePaint() {
    if (S.paintRaf) return;
    S.paintRaf = requestAnimationFrame(() => {
      S.paintRaf = 0;
      paint();
    });
  }

  const LIVING_STATES = ['working', 'resolved', 'open'];
  const livingState = (lm) => (lm.status === 'resolved' ? 'resolved' : (lm.status === 'working' ? 'working' : 'open'));

  function paint() {
    if (!S.open) return;
    const live = new Set();
    // Drafts keep their global `#n` (the order the server numbers them); living marks keep the sent `#n`.
    const entries = [];
    S.marks.forEach((mark, i) => {
      if (onTake(mark)) entries.push({ mark, num: i + 1, lm: null });
    });
    for (const { mark, lm } of livingEntries()) entries.push({ mark, num: lm.num, lm });
    for (const { mark, num, lm } of entries) {
      live.add(mark.id);
      let nodes = S.nodes.get(mark.id);
      if (nodes && nodes.sig !== `${mark.kind}|${lm ? 'L' : 'D'}`) {
        nodes.g.remove();
        nodes.badge.remove();
        S.nodes.delete(mark.id);
        nodes = null;
      }
      if (!nodes) nodes = buildNodes(mark, lm);
      const view = markView(mark);
      S.views.set(mark.id, view);
      nodes.g.classList.toggle('is-out', !view.visible);
      if (view.pts.length) {
        if (mark.kind === 'pin') {
          const p = view.pts[0];
          for (const c of [nodes.ring, nodes.dot]) {
            c.setAttribute('cx', fmt(p.x));
            c.setAttribute('cy', fmt(p.y));
          }
        } else if (mark.kind === 'box') {
          const b = bboxOf(view.pts);
          const r = { left: b.minX, top: b.minY, width: b.width, height: b.height };
          setRect(nodes.box, r, 2);
          setRect(nodes.boxGlow, r, 2);
        } else {
          const d = smoothPath(view.pts);
          nodes.path.setAttribute('d', d);
          nodes.glow.setAttribute('d', d);
          if (nodes.head) nodes.head.setAttribute('d', arrowHeadPath(view.pts, 15));
        }
      }
      let label = `#${num}`;
      if (lm) {
        const st = livingState(lm);
        if (nodes.status !== st) {
          nodes.status = st;
          for (const s of LIVING_STATES) {
            nodes.g.classList.toggle(`is-${s}`, s === st);
            nodes.badge.classList.toggle(`is-${s}`, s === st);
          }
        }
        if (st === 'resolved') label = `#${num} ✓`;
        nodes.num.title = st === 'resolved'
          ? `${agentName(lm.resolvedBy)}: ${lm.reply || 'Done'} · tap for reply`
          : (st === 'working' ? `#${num} · agent working…` : `#${num} · still open`);
        nodes.badge.classList.toggle('is-active', S.card?.type === 'living' && S.card.id === lm.id);
      } else {
        nodes.num.title = mark.note || 'Tap to add a note';
        nodes.badge.classList.toggle('has-note', Boolean(mark.note));
        nodes.badge.classList.toggle('is-active', S.noteId === mark.id);
      }
      if (nodes.num.textContent !== label) {
        nodes.num.textContent = label;
        nodes.bw = 0;
      }
      const b = view.badge;
      nodes.badge.classList.toggle('is-out', !(view.visible && b && inFrame(b, 10)));
      if (b) nodes.badge.style.transform = `translate3d(${fmt(b.x + badgeNudge(mark, nodes, b))}px, ${fmt(b.y)}px, 0)`;
      if (nodes.fresh) {
        nodes.fresh = false;
        nodes.badge.classList.add('is-new');
        setTimeout(() => nodes.badge.classList.remove('is-new'), 1600);
      }
    }
    for (const [id, nodes] of S.nodes) {
      if (live.has(id)) continue;
      nodes.g.remove();
      nodes.badge.remove();
      S.nodes.delete(id);
      S.views.delete(id);
    }
    paintPins();
    if (S.noteId) positionNote();
    if (S.card) positionCard();
  }

  /* ----- M1 · M2 · M3 pre-flight pins: amber pills glued to their element via studio:anchors ----- */

  const pinNodes = new Map(); // pin id -> button
  const pinPos = new Map(); // pin id -> { x, y, vis } (stage px, for the anchored card)

  function paintPins() {
    const pins = S.open && !S.pinsHidden ? pinList() : [];
    const seen = new Set();
    let dock = 0;
    for (const pin of pins) {
      seen.add(pin.id);
      let node = pinNodes.get(pin.id);
      if (!node) {
        node = document.createElement('button');
        node.type = 'button';
        node.className = 'ps-pfpin';
        node.dataset.pin = pin.id;
        el.pins.append(node);
        pinNodes.set(pin.id, node);
      }
      const answered = pin.status === 'answered';
      const drafted = S.pinReplies.has(pin.id);
      const label = answered || drafted ? `${pin.label} ✓` : pin.label;
      if (node.textContent !== label) node.textContent = label;
      node.classList.toggle('is-answered', answered && !drafted);
      node.classList.toggle('is-drafted', drafted);
      node.classList.toggle('is-active', S.card?.type === 'pin' && S.card.id === pin.id);
      const tip = `${agentName(pin.by)} · ${pin.label}: ${pin.note}`;
      if (node.title !== tip) {
        node.title = tip;
        node.setAttribute('aria-label', `${tip}${answered || drafted ? ' (answered)' : ''}`);
      }
      let pos = null;
      let vis = false;
      let below = false;
      const here = pinOnPage(pin);
      const r = here ? S.anchorRects[`P:${pin.id}`] : null;
      const anchorable = here && Boolean(pin.selector || pin.textExact || pin.rect || typeof pin.scrollY === 'number');
      if (r) {
        // Seat on the element's top edge when there is headroom; if the element hugs the top of the frame
        // (like a header/logo), tuck neatly under its bottom edge so the pin never covers the app title.
        const p = toStage(r.left, r.top);
        const bottom = p.y + Math.max(0, r.height) * (S.layout.scale || 1);
        const x = clamp(p.x, S.layout.offX + 4, S.layout.offX + S.layout.dispW - 56);
        if (p.y < S.layout.offY + 28 && bottom + 30 < S.layout.offY + S.layout.dispH) {
          below = true;
          pos = { x, y: bottom + 4, bottom: bottom + 32 };
        } else {
          pos = { x, y: Math.max(p.y, S.layout.offY + 30), bottom };
        }
        vis = r.inView !== false && inFrame(p, 14);
      } else if (anchorable && performance.now() - (S.anchorsSentAt || 0) < 700) {
        // Its rect is a frame away: stay hidden rather than flash in the dock and jump.
        pos = { x: S.layout.offX + 10, y: S.layout.offY + 18 };
        vis = false;
        if (!S.pinGraceTimer) {
          S.pinGraceTimer = setTimeout(() => {
            S.pinGraceTimer = 0;
            schedulePaint();
          }, 720);
        }
      } else {
        // Off-route or not anchorable: dock in the frame's top-left so Tab / tap can still reach it.
        pos = { x: S.layout.offX + 10, y: S.layout.offY + 18 + dock * 32 };
        dock += 1;
        vis = true;
      }
      if (!S.ready) vis = false;
      node.classList.toggle('is-docked', !r);
      node.classList.toggle('is-below', below);
      node.classList.toggle('is-out', !vis);
      node.style.transform = `translate3d(${fmt(pos.x)}px, ${fmt(pos.y)}px, 0)`;
      pinPos.set(pin.id, { x: pos.x, y: pos.y, bottom: pos.bottom ?? pos.y + 12, vis });
    }
    for (const [id, node] of pinNodes) {
      if (seen.has(id)) continue;
      node.remove();
      pinNodes.delete(id);
      pinPos.delete(id);
    }
  }

  function clearPinNodes() {
    for (const node of pinNodes.values()) node.remove();
    pinNodes.clear();
    pinPos.clear();
  }

  function clearMarkNodes() {
    for (const nodes of S.nodes.values()) {
      nodes.g.remove();
      nodes.badge.remove();
    }
    S.nodes.clear();
    S.views.clear();
  }

  /* ----- live stroke ----- */

  /** Screen-px travel of a live stroke (view points are iframe px or natural image px). */
  function liveTravel(s) {
    const a = s.view[0];
    const b = s.view[s.view.length - 1];
    return a && b ? Math.hypot(b.x - a.x, b.y - a.y) * (S.layout.scale || 1) : 0;
  }

  /** `mark`: nothing until the drag passes 14 screen px, then a crisp lime box start → finger. `arrow`: path + head. */
  function paintLive() {
    if (S.liveRaf) return;
    S.liveRaf = requestAnimationFrame(() => {
      S.liveRaf = 0;
      const s = S.drawing;
      if (!s) {
        clearLive();
        return;
      }
      const color = COLORS[s.color] || COLORS.lime;
      if (s.tool !== 'arrow') {
        if (liveTravel(s) < TAP_SLOP) {
          clearLive();
          return;
        }
        const a = s.view[0];
        const b = s.view[s.view.length - 1];
        const r = cornerRect(toStage(a.x, a.y), toStage(b.x, b.y));
        for (const node of [el.liveBox, el.liveBoxGlow]) {
          node.setAttribute('stroke', color);
          setRect(node, r, 2);
          node.setAttribute('visibility', 'visible');
        }
        return;
      }
      const pts = s.view.map((p) => toStage(p.x, p.y));
      const body = smoothPath(pts);
      el.live.setAttribute('stroke', color);
      el.liveGlow.setAttribute('stroke', color);
      el.liveHead.setAttribute('fill', color);
      el.live.setAttribute('d', body);
      el.liveGlow.setAttribute('d', body);
      el.liveHead.setAttribute('d', pts.length > 2 ? arrowHeadPath(pts, 15) : '');
    });
  }

  function clearLive() {
    for (const p of [el.live, el.liveGlow, el.liveHead]) p.setAttribute('d', '');
    for (const r of [el.liveBox, el.liveBoxGlow]) r.setAttribute('visibility', 'hidden');
  }

  /* ----- bridge events (web mode) ----- */

  function trackScroll(d) {
    if (typeof d.scrollX === 'number') S.page.scrollX = d.scrollX;
    if (typeof d.scrollY === 'number') S.page.scrollY = d.scrollY;
  }

  function onReady(d) {
    S.ready = true;
    clearTimeout(S.readyTimer);
    Object.assign(S.page, {
      url: d.pageUrl || S.page.url,
      route: d.route || '',
      innerW: d.innerWidth || 0,
      innerH: d.innerHeight || 0,
    });
    if (S.page.url) S.pageUrlBy[S.contender] = S.page.url;
    if (d.docHeight) S.docH = d.docHeight;
    S.anchorRects = {};
    el.frame.classList.remove('is-swapping', 'is-reloading');
    showStatus(null);
    sendConfig();
    sendAnchors();
    restoreScroll(d);
    if (S.pendingPin) {
      const id = S.pendingPin;
      S.pendingPin = null;
      setTimeout(() => {
        const pin = pinList().find((p) => p.id === id);
        if (pin && S.open) glideToPin(pin);
      }, 140);
    }
    paintNow();
  }

  /**
   * Hot reload / A | B swap: put you back where he was once the new page is ready. Re-applied on the
   * `load` ready too (late images grow the page), smooth the first time, instant after.
   */
  function restoreScroll(d) {
    const r = S.restore;
    if (!r) return;
    if (Date.now() > r.until) {
      S.restore = null;
      return;
    }
    const ih = d.innerHeight || S.page.innerH || 0;
    let y = r.y || 0;
    if (r.ratio !== null && r.ratio !== undefined && d.docHeight > ih) y = r.ratio * (d.docHeight - ih);
    post({ type: 'studio:scroll_to', pageX: Math.max(0, Math.round(r.x || 0)), pageY: Math.max(0, Math.round(y)), behavior: r.n ? 'auto' : 'smooth' });
    r.n += 1;
    if (r.n >= 2) S.restore = null;
  }

  function onHover(d) {
    if (!d.rect || S.drawing || !S.open) {
      hideHover();
      return;
    }
    const { scale } = S.layout;
    const p = toStage(d.rect.left, d.rect.top);
    Object.assign(el.hover.style, {
      transform: `translate3d(${fmt(p.x)}px, ${fmt(p.y)}px, 0)`,
      width: `${fmt(Math.max(2, d.rect.width * scale))}px`,
      height: `${fmt(Math.max(2, d.rect.height * scale))}px`,
    });
    el.hoverLabel.textContent = domLabel(d.dom);
    el.hover.classList.toggle('label-below', p.y - S.layout.offY < 24);
    el.hover.classList.remove('hidden');
  }

  function hideHover() {
    el.hover.classList.add('hidden');
  }

  /** Any new stroke or pin saves + closes the open note card first. */
  function beginInk() {
    hideNote();
    closeMenu();
    hideHover();
    hideCue();
  }

  function startStroke(stroke) {
    beginInk();
    S.drawing = { ...stroke, color: stroke.color || S.color };
    paintLive();
  }

  function pushPoint(s, view, page) {
    const last = s.view[s.view.length - 1];
    if (last && Math.hypot(view.x - last.x, view.y - last.y) < 1.2) return;
    s.view.push(view);
    s.page.push(page);
  }

  function onDrawStart(d) {
    trackScroll(d);
    startStroke({
      tool: d.tool,
      color: d.color,
      view: [{ x: d.x, y: d.y }],
      page: [{ x: d.pageX, y: d.pageY }],
      startDom: d.startDom || d.dom || null,
      scrollX: d.scrollX,
      scrollY: d.scrollY,
      pageUrl: d.pageUrl,
      route: d.route,
    });
  }

  function onDrawMove(d) {
    if (!S.drawing) onDrawStart({ ...d, dom: null });
    const s = S.drawing;
    for (const p of Array.isArray(d.points) ? d.points : [d]) {
      pushPoint(s, { x: p.x, y: p.y }, { x: p.pageX, y: p.pageY });
    }
    paintLive();
  }

  /** Drag release from the bridge: `box` (Mark) or `arrow`. Taps arrive separately as `preview:pin`. */
  function onDrawEnd(d) {
    const s = S.drawing;
    S.drawing = null;
    clearLive();
    trackScroll(d);
    if (!s || d.cancelled) return;
    pushPoint(s, { x: d.x, y: d.y }, { x: d.pageX, y: d.pageY });
    const scale = S.layout.scale || 1;
    const travel = typeof d.travel === 'number' ? d.travel * scale : liveTravel(s);
    const arrow = (d.kind || s.tool) === 'arrow';
    if (arrow) {
      if (travel < TAP_SLOP) return; // an arrow needs a real A → B flick
      addMark({
        kind: 'arrow',
        color: d.color || s.color,
        dom: d.startDom || s.startDom,
        targetDom: d.endDom || null,
        pageUrl: d.pageUrl || s.pageUrl,
        route: d.route || s.route,
        scrollX: s.scrollX,
        scrollY: s.scrollY,
        rect: d.rect || d.bbox || null,
        pageRect: d.pageRect || d.pageBbox || null,
        points: s.page,
      });
      return;
    }
    const pr = d.pageRect || d.pageBbox;
    if (!pr) return;
    addMark({
      kind: 'box',
      color: d.color || s.color,
      dom: d.dom || s.startDom,
      pageUrl: d.pageUrl || s.pageUrl,
      route: d.route || s.route,
      scrollX: s.scrollX,
      scrollY: s.scrollY,
      rect: d.rect || d.bbox || null,
      pageRect: pr,
      points: [{ x: pr.left, y: pr.top }, { x: pr.left + pr.width, y: pr.top + pr.height }],
    });
  }

  /** Quick tap (< 14 screen px travel) from the bridge: a crisp pin on the element under the tip. */
  function onPin(d) {
    S.drawing = null;
    clearLive();
    trackScroll(d);
    beginInk();
    addMark({
      kind: 'pin',
      color: d.color,
      dom: d.dom || null,
      pageUrl: d.pageUrl,
      route: d.route,
      scrollX: d.scrollX,
      scrollY: d.scrollY,
      rect: { left: d.x, top: d.y, width: 0, height: 0 },
      pageRect: { left: d.pageX, top: d.pageY, width: 0, height: 0 },
      points: [{ x: d.pageX, y: d.pageY }],
    });
  }

  function onAnchorRects(d) {
    trackScroll(d);
    S.anchorRects = d.rects && typeof d.rects === 'object' ? d.rects : {};
    if (d.pageUrl) {
      S.page.url = d.pageUrl;
      S.pageUrlBy[S.contender] = d.pageUrl;
    }
    if (d.innerWidth) S.page.innerW = d.innerWidth;
    if (d.innerHeight) S.page.innerH = d.innerHeight;
    if (d.docHeight) S.docH = d.docHeight;
    schedulePaint();
  }

  function onMessage(e) {
    if (!S.open || !isWeb()) return;
    if (e.origin !== location.origin || e.source !== el.iframe.contentWindow) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || typeof d.type !== 'string' || !d.type.startsWith('preview:')) return;
    if (d.targetId && d.targetId !== activeTargetId()) return;
    switch (d.type) {
      case 'preview:ready': onReady(d); break;
      case 'preview:hover': onHover(d); break;
      case 'preview:draw_start': onDrawStart(d); break;
      case 'preview:draw_move': onDrawMove(d); break;
      case 'preview:draw_end': onDrawEnd(d); break;
      case 'preview:pin': onPin(d); break;
      case 'preview:anchor_rects': onAnchorRects(d); break;
      default: break;
    }
  }

  /* ----- image mode: the overlay captures pointer events directly ----- */

  function imagePoint(e) {
    const r = el.stage.getBoundingClientRect();
    const { scale, offX, offY } = S.layout;
    return {
      x: clamp((e.clientX - r.left - offX) / scale, 0, S.image.nw),
      y: clamp((e.clientY - r.top - offY) / scale, 0, S.image.nh),
    };
  }

  /** Same physics as web: S Pen always marks; finger / mouse only while ▢ Mark or ↗ Arrow is lit. */
  function onCaptureDown(e) {
    if (!isImage() || !S.image.nw) return;
    const pt = e.pointerType || 'mouse';
    const isPen = pt === 'pen';
    if (!isPen && S.mode === 'browse') return;
    if (pt === 'mouse' && e.button > 0) return;
    if (!isPen && e.isPrimary === false) return;
    if (S.drawing) {
      if (S.drawing.pointerId === e.pointerId) return;
      S.drawing = null; // a stroke that lost its pointerup never blocks the next one
      clearLive();
    }
    e.preventDefault();
    const p = imagePoint(e);
    startStroke({
      tool: S.mode === 'arrow' ? 'arrow' : 'mark',
      color: S.color,
      view: [p],
      page: [p],
      pageUrl: S.preview.imageUrl,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
    });
    try { el.capture.setPointerCapture(e.pointerId); } catch {}
  }

  function onCaptureMove(e) {
    const s = S.drawing;
    if (!s || s.pointerId !== e.pointerId) return;
    e.preventDefault();
    const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
    for (const ev of evs && evs.length ? evs : [e]) {
      const p = imagePoint(ev);
      pushPoint(s, p, p);
    }
    paintLive();
  }

  function onCaptureUp(e) {
    const s = S.drawing;
    if (!s || s.pointerId !== e.pointerId) return;
    S.drawing = null;
    clearLive();
    try { el.capture.releasePointerCapture(e.pointerId); } catch {}
    if (e.type === 'pointercancel') return;
    const p = imagePoint(e);
    pushPoint(s, p, p);
    const travel = Math.hypot(e.clientX - s.startX, e.clientY - s.startY);
    const url = S.preview.imageUrl;
    if (s.tool === 'arrow') {
      if (travel < TAP_SLOP) return;
      const b = bboxOf(s.page);
      const region = { left: r1(b.minX), top: r1(b.minY), width: r1(b.width), height: r1(b.height) };
      addMark({ kind: 'arrow', color: s.color, pageUrl: url, rect: region, pageRect: region, points: s.page });
      return;
    }
    const a = s.page[0];
    if (travel < TAP_SLOP) {
      const at = { left: r1(a.x), top: r1(a.y), width: 0, height: 0 };
      addMark({ kind: 'pin', color: s.color, pageUrl: url, rect: at, pageRect: at, points: [a] });
      return;
    }
    const r = cornerRect(a, p);
    const region = { left: r1(r.left), top: r1(r.top), width: r1(r.width), height: r1(r.height) };
    addMark({
      kind: 'box',
      color: s.color,
      pageUrl: url,
      rect: region,
      pageRect: region,
      points: [{ x: r.left, y: r.top }, { x: r.left + r.width, y: r.top + r.height }],
    });
  }

  /* ----- auto-popping anchored note card ----- */

  function markLabel(m) {
    if (m.kind === 'arrow') return 'Move A → B';
    if (m.color === 'red') return 'Cut';
    if (m.color === 'green') return 'Lock';
    if (m.kind === 'pin') return 'Pin';
    if (m.kind === 'box') return 'Box';
    return 'Circle';
  }

  function notePlaceholder(m) {
    if (m.kind === 'arrow') return 'Optional note for this move';
    if (m.color === 'red') return 'Optional note (blank = cut this)';
    if (m.color === 'green') return 'Optional note (blank = keep this)';
    return 'What should change?';
  }

  function noteSubHtml(m) {
    if (isImage()) {
      const r = m.pageRect;
      const where = m.kind === 'box' && r ? `Image box ${Math.round(r.width)}×${Math.round(r.height)}` : (m.kind === 'pin' ? 'Image spot' : 'Image region');
      return `<span class="ps-note-region">${esc(where)}</span>`;
    }
    const one = (dom) => {
      if (!dom) return '<span class="ps-note-region">Page region</span>';
      const text = snippet(dom.text);
      return `<code>${esc(dom.selector || domLabel(dom))}</code>${text ? ` <span class="ps-note-text">“${esc(text)}”</span>` : ''}`;
    };
    if (m.kind === 'arrow') {
      return `<span class="ps-note-ab">A</span>${one(m.dom)}<span class="ps-note-ab">B</span>${one(m.targetDom)}`;
    }
    return one(m.dom);
  }

  /** One shared ⌨ preference drives the mark note AND the pin / reply card inputs. */
  function applyKbd() {
    const on = S.kbd === 'text';
    for (const [input, btn] of [[el.noteInput, el.noteKbd], [el.cardInput, el.cardKbd]]) {
      input.setAttribute('inputmode', S.kbd);
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', String(on));
      btn.title = on ? 'Touch keyboard on · tap for Bluetooth-keyboard mode' : 'Show touch keyboard / voice';
    }
  }

  function openNote(id) {
    const idx = S.marks.findIndex((m) => m.id === id);
    if (idx < 0) return;
    if (S.noteId && S.noteId !== id) saveNote();
    const m = S.marks[idx];
    S.noteId = id;
    el.note.style.setProperty('--mark-color', COLORS[m.color]);
    el.noteTitle.textContent = `#${idx + 1} · ${markLabel(m)}`;
    el.noteSub.innerHTML = noteSubHtml(m);
    el.noteInput.value = m.note || '';
    el.noteInput.placeholder = notePlaceholder(m);
    applyKbd();
    el.note.classList.remove('hidden');
    paint();
    positionNote();
    try { el.noteInput.focus({ preventScroll: true }); } catch { el.noteInput.focus(); }
  }

  function saveNote() {
    const m = S.marks.find((x) => x.id === S.noteId);
    if (m) m.note = el.noteInput.value.trim().slice(0, 1000);
  }

  function hideNote() {
    if (!S.noteId) return;
    saveNote();
    S.noteId = null;
    el.note.classList.add('hidden');
    if (document.activeElement === el.noteInput) el.noteInput.blur();
    schedulePaint();
  }

  /**
   * Beside the mark's badge when there is room; on narrow screens (412×915) it stacks under/over the
   * mark instead of covering it. Always clamped so it never clips off the right or bottom edge.
   */
  function positionNote() {
    const view = S.views.get(S.noteId);
    const shown = Boolean(view?.badge && view.visible);
    const sw = el.stage.clientWidth;
    const sh = el.stage.clientHeight;
    const a = shown ? view.badge : { x: sw / 2, y: sh / 3 };
    const cw = el.note.offsetWidth;
    const ch = el.note.offsetHeight;
    const stageTop = el.stage.getBoundingClientRect().top;
    const dock = S.barHidden ? el.showBtn : el.capsule;
    const floor = Math.min(sh, dock.getBoundingClientRect().top - stageTop) - 8;
    const maxX = Math.max(8, sw - cw - 8);
    const maxY = Math.max(8, floor - ch);
    const mark = S.marks.find((m) => m.id === S.noteId);
    let x;
    let y;
    if (shown && mark?.kind === 'box' && view.pts.length) {
      // A box is an area: the card goes under (or over) it, never on top of what you just framed.
      const b = bboxOf(view.pts);
      x = b.minX;
      if (b.maxY + 12 <= maxY) y = b.maxY + 12;
      else if (b.minY - ch - 12 >= 8) y = b.minY - ch - 12;
      else if (b.maxX + 16 + cw <= sw - 8) { x = b.maxX + 16; y = b.minY; }
      else if (b.minX - 16 - cw >= 8) { x = b.minX - cw - 16; y = b.minY; }
      else y = maxY;
    } else if (a.x + 16 + cw <= sw - 8 || a.x - 16 - cw >= 8 || !shown) {
      x = a.x + 16 + cw <= sw - 8 ? a.x + 16 : a.x - cw - 16;
      y = a.y + 14 > maxY ? a.y - ch - 14 : a.y + 14;
    } else {
      const b = bboxOf(view.pts.length ? view.pts : [a]);
      x = (b.minX + b.maxX) / 2 - cw / 2;
      y = b.maxY + 12 <= maxY ? b.maxY + 12 : b.minY - ch - 12;
    }
    x = clamp(x, 8, maxX);
    y = clamp(y, 8, maxY);
    el.note.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }

  /* ----- Pre-Flight Question Card (pins) + Agent Reply Card (living marks) ----- */

  const followDrafts = new Map(); // living id -> unsent follow-up text

  function cardPin() {
    return S.card?.type === 'pin' ? pinList().find((p) => p.id === S.card.id) || null : null;
  }

  function cardLiving() {
    return S.card?.type === 'living' ? livingList().find((lm) => lm.id === S.card.id) || null : null;
  }

  /** Persist whatever is typed in the open card (pin reply drafts count toward Send (N)). */
  function saveCard() {
    if (!S.card) return;
    const text = el.cardInput.value.trim().slice(0, 600);
    if (S.card.type === 'pin') {
      const pin = cardPin();
      if (!pin) return;
      const had = S.pinReplies.has(pin.id);
      if (text) S.pinReplies.set(pin.id, { id: pin.id, label: pin.label, reply: text });
      else S.pinReplies.delete(pin.id);
      if (had !== Boolean(text)) {
        syncChrome();
        schedulePaint();
      }
    } else if (text) {
      followDrafts.set(S.card.id, text);
    } else {
      followDrafts.delete(S.card.id);
    }
  }

  function hideCard() {
    if (!S.card) return;
    saveCard();
    S.card = null;
    el.card.classList.add('hidden');
    if (document.activeElement === el.cardInput) el.cardInput.blur();
    schedulePaint();
  }

  function focusCardInput() {
    if (el.cardRow.classList.contains('hidden')) return;
    try { el.cardInput.focus({ preventScroll: true }); } catch { el.cardInput.focus(); }
  }

  function renderCard({ fresh = false } = {}) {
    const pin = cardPin();
    const lm = pin ? null : cardLiving();
    if (!pin && !lm) {
      S.card = null;
      el.card.classList.add('hidden');
      return;
    }
    let chip;
    let title;
    let step = '';
    let body;
    let actions;
    let color;
    let input = true;
    let placeholder;
    let value = '';
    if (pin) {
      const pins = pinList();
      const idx = pins.findIndex((p) => p.id === pin.id);
      const answered = pin.status === 'answered';
      color = answered ? EMERALD : AMBER;
      chip = `${pin.label}${answered || S.pinReplies.has(pin.id) ? ' ✓' : ''}`;
      title = `${agentName(pin.by)} · ${pin.label}`;
      step = pins.length > 1 ? `${idx + 1}/${pins.length}` : '';
      body = `<p class="ps-card-q">${esc(pin.note)}</p>${answered && pin.reply ? `<p class="ps-card-prev">Answered: “${esc(snippet(pin.reply, 120))}”</p>` : ''}`;
      placeholder = `Reply to ${pin.label}…`;
      value = S.pinReplies.get(pin.id)?.reply || '';
      const nav = pins.length > 1
        ? '<button type="button" class="ps-card-btn is-icon" data-card-prev aria-label="Previous pin (Shift+Tab)" title="Previous pin (Shift+Tab)">‹</button><button type="button" class="ps-card-btn is-icon" data-card-next aria-label="Next pin (Tab)" title="Next pin (Tab)">›</button>'
        : '';
      actions = `${nav}<button type="button" class="ps-card-btn" data-card-dismiss-pin title="Remove this pin">Dismiss</button><span class="ps-card-spacer"></span><button type="button" class="ps-card-btn is-lime" data-card-save>${S.pinReplies.has(pin.id) ? 'Update reply' : 'Save reply'}</button>`;
    } else {
      const st = livingState(lm);
      color = st === 'resolved' ? EMERALD : (st === 'working' ? AMBER : COLORS.lime);
      chip = `#${lm.num}${st === 'resolved' ? ' ✓' : ''}`;
      const where = hasB() ? ` · Take ${takeOf(lm)}` : '';
      if (st === 'resolved') {
        title = `${agentName(lm.resolvedBy || S.preview?.lastReloadBy)} · reply${where}`;
        body = `<p class="ps-card-reply">${esc(lm.reply || S.preview?.lastReloadSummary || 'Done')}</p>`;
      } else if (st === 'working') {
        const names = (S.preview?.workingAgents || []).map(agentName).join(' + ') || 'Agent';
        title = `${names} working${where}`;
        body = '<p class="ps-card-q"><span class="ps-live-dot is-amber" aria-hidden="true"></span> On it — this flips to an emerald ✓ when the page reloads.</p>';
        input = false;
      } else {
        title = `Still open${where}`;
        body = '<p class="ps-card-q">The agent finished without reloading. Follow up or clear it.</p>';
      }
      if (lm.note) body += `<p class="ps-card-prev">You: “${esc(snippet(lm.note, 120))}”</p>`;
      placeholder = `Follow up on #${lm.num}…`;
      value = followDrafts.get(lm.id) || '';
      actions = st === 'working'
        ? ''
        : `<button type="button" class="ps-card-btn" data-card-clear>${st === 'resolved' ? 'Clear ✓' : 'Clear'}</button><span class="ps-card-spacer"></span><button type="button" class="ps-card-btn is-lime" data-card-save>Follow up</button>`;
    }
    el.card.style.setProperty('--mark-color', color);
    el.card.dataset.type = pin ? 'pin' : 'living';
    el.cardChip.textContent = chip;
    el.cardTitle.textContent = title;
    el.cardStep.textContent = step;
    el.cardBody.innerHTML = body;
    el.cardActions.innerHTML = actions;
    el.cardActions.classList.toggle('hidden', !actions);
    el.cardRow.classList.toggle('hidden', !input);
    el.cardInput.placeholder = placeholder;
    if (fresh) el.cardInput.value = value;
    applyKbd();
    el.card.classList.remove('hidden');
  }

  function openCard(type, id, { focus = true } = {}) {
    if (S.card && (S.card.type !== type || S.card.id !== id)) saveCard();
    hideNote();
    closeMenu();
    hideCue();
    S.card = { type, id };
    renderCard({ fresh: true });
    if (!S.card) return;
    paintNow();
    positionCard();
    if (focus) focusCardInput();
  }

  /** Scroll the live page to a pin (navigating first when it lives on another route). */
  function glideToPin(pin) {
    if (!isWeb()) return;
    if (pin.pageUrl && !pinOnPage(pin)) {
      const prefix = (String(takeProxy(S.contender) || '').match(/^(.*?\/__preview\/[^/?#]+)/) || [])[1];
      if (prefix) {
        S.pendingPin = pin.id;
        navigateFrame(withRev(`${prefix}${routeOf(pin.pageUrl)}`, S.loadedRev));
        return;
      }
    }
    const r = S.anchorRects[`P:${pin.id}`];
    const vh = S.page.innerH || S.layout.lh || 0;
    const msg = { type: 'studio:scroll_to', behavior: 'smooth' };
    if (pin.selector) msg.selector = pin.selector;
    if (r) msg.pageY = Math.max(0, Math.round(r.top + S.page.scrollY - vh / 2 + r.height / 2));
    else if (pin.rect) msg.pageY = Math.max(0, Math.round(pin.rect.top - vh / 3));
    else if (typeof pin.scrollY === 'number') msg.pageY = Math.max(0, pin.scrollY);
    if (msg.selector || typeof msg.pageY === 'number') post(msg);
  }

  function openPinCard(id) {
    const pin = pinList().find((p) => p.id === id);
    if (!pin) return;
    glideToPin(pin);
    openCard('pin', id);
  }

  /** Tab / Shift+Tab (or ‹ ›): glide M1 → M2 → M3 on the active take. */
  function cyclePin(dir) {
    const pins = pinList();
    if (!pins.length) return;
    saveCard();
    let i = S.card?.type === 'pin' ? pins.findIndex((p) => p.id === S.card.id) : -1;
    i = i < 0 ? (dir > 0 ? 0 : pins.length - 1) : (i + dir + pins.length) % pins.length;
    openPinCard(pins[i].id);
  }

  /** Enter in a card: pins save + glide to the next unanswered pin; replies become a fresh follow-up mark. */
  function submitCard() {
    if (!S.card) return;
    if (S.card.type === 'pin') {
      saveCard();
      const pins = pinList();
      const i = pins.findIndex((p) => p.id === S.card.id);
      const next = pins.slice(i + 1).concat(pins.slice(0, Math.max(0, i)))
        .find((p) => p.status !== 'answered' && !S.pinReplies.has(p.id));
      if (next) openPinCard(next.id);
      else hideCard();
      return;
    }
    const lm = cardLiving();
    const text = el.cardInput.value.trim();
    if (!lm) return;
    if (!text) {
      focusCardInput();
      return;
    }
    if (addFollowUp(lm, text)) {
      followDrafts.delete(lm.id);
      el.cardInput.value = '';
      hideCard();
    }
  }

  /** A follow-up on a living mark is a fresh draft mark on the same spot (rides the next Send). */
  function addFollowUp(lm, text) {
    if (S.marks.length >= MAX_MARKS) {
      toast(`${MAX_MARKS} marks max per drop — send these first`);
      return false;
    }
    const g = livingGeo.get(lm.id);
    idSeq += 1;
    const id = `m${Date.now().toString(36)}${idSeq}`;
    let mark;
    if (g) {
      const { shown, ...rest } = g; // eslint-disable-line no-unused-vars
      mark = { ...rest, id, pts: g.pts.map((p) => ({ ...p })) };
    } else {
      const r = S.anchorRects[`L:${lm.id}`];
      const pr = r ? { left: r1(r.left + S.page.scrollX), top: r1(r.top + S.page.scrollY), width: r1(r.width), height: r1(r.height) } : null;
      mark = {
        id,
        kind: pr ? 'box' : 'note',
        color: 'lime',
        dom: lm.label ? { selector: lm.label, tag: '', text: '', ...(pr ? { pageRect: pr } : {}) } : null,
        targetDom: null,
        pageUrl: S.page.url || '',
        route: S.page.route || '',
        scrollX: Math.round(S.page.scrollX),
        scrollY: Math.round(S.page.scrollY),
        rect: r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null,
        pageRect: pr,
        pts: pr ? [{ x: pr.left, y: pr.top, rx: 0, ry: 0 }, { x: pr.left + pr.width, y: pr.top + pr.height, rx: 1, ry: 1 }] : [],
      };
    }
    mark.note = `Follow-up on #${lm.num}: ${text}`.slice(0, 1000);
    if (hasB()) mark.contender = takeOf(lm);
    else delete mark.contender;
    S.marks.push(mark);
    sendAnchors();
    paintNow();
    syncChrome();
    toast(`Follow-up added · Send (${sendCount()})`);
    return true;
  }

  function persistClearLiving(query) {
    const chId = S.channelId || getChannel()?.id;
    if (!chId) return;
    api(`/api/channels/${encodeURIComponent(chId)}/preview/marks${query}`, { method: 'DELETE' }).catch(() => {});
  }

  function dismissLiving(lm, { persist = false } = {}) {
    dismissed.add(livingKey(lm));
    if (S.card?.type === 'living' && S.card.id === lm.id) hideCard();
    if (persist) persistClearLiving(`?id=${encodeURIComponent(lm.id)}`);
  }

  /** Quiet `Clear ✓`: dismiss every reviewed (resolved — or, if none, open) living mark (persisted across refresh/devices). */
  function clearLiving(which = 'resolved') {
    for (const lm of livingList()) if (livingState(lm) === which) dismissLiving(lm);
    persistClearLiving(`?status=${encodeURIComponent(which)}`);
    sendAnchors();
    paintNow();
    syncChrome();
  }

  /** Beside its pill / badge when there is room, stacked under it on narrow screens; never off-screen. */
  function positionCard() {
    if (!S.card || el.card.classList.contains('hidden')) return;
    let a = null;
    if (S.card.type === 'pin') {
      const p = pinPos.get(S.card.id);
      if (p && p.vis) a = { x: p.x + 40, y: p.y - 12, bottom: p.bottom };
    } else {
      const v = S.views.get(`L:${S.card.id}`);
      if (v?.visible && v.badge) a = v.badge;
    }
    const sw = el.stage.clientWidth;
    const sh = el.stage.clientHeight;
    const cw = el.card.offsetWidth;
    const ch = el.card.offsetHeight;
    const stageTop = el.stage.getBoundingClientRect().top;
    const dock = S.barHidden ? el.showBtn : el.capsule;
    const floor = Math.min(sh, dock.getBoundingClientRect().top - stageTop) - 8;
    const maxX = Math.max(8, sw - cw - 8);
    const maxY = Math.max(8, floor - ch);
    let x;
    let y;
    if (!a) {
      x = (sw - cw) / 2;
      y = Math.min(maxY, sh * 0.22);
    } else if (a.x + 14 + cw <= sw - 8) {
      x = a.x + 14;
      y = a.y + 14 > maxY ? a.y - ch - 14 : a.y + 14;
    } else if (a.x - 14 - cw >= 8) {
      x = a.x - cw - 14;
      y = a.y + 14 > maxY ? a.y - ch - 14 : a.y + 14;
    } else {
      // Narrow (412 portrait): under the element it is about (pins know its bottom), else above it.
      const below = (a.bottom ?? a.y) + 12;
      x = a.x - cw / 2;
      if (below <= maxY) y = below;
      else if (a.y - ch - 22 >= 8) y = a.y - ch - 22;
      else y = maxY;
    }
    el.card.style.transform = `translate3d(${Math.round(clamp(x, 8, maxX))}px, ${Math.round(clamp(y, 8, maxY))}px, 0)`;
  }

  /* ----- Living status pill: "Agent working…" (amber pulse) → "✓ Agent · 2 resolved · Clear ✓" ----- */

  function renderLivePill() {
    let html = '';
    let kind = '';
    if (S.open && S.preview) {
      const list = livingList();
      const working = list.filter((m) => livingState(m) === 'working');
      const resolved = list.filter((m) => livingState(m) === 'resolved');
      const open = list.filter((m) => livingState(m) === 'open');
      const flash = S.liveFlash && S.liveFlash.until > Date.now() ? S.liveFlash.text : '';
      if (S.sending && S.sendPhase === 'capture') {
        kind = 'capture';
        html = '<span class="ps-spinner" aria-hidden="true"></span><span>Capturing 2x crops…</span>';
      } else if (working.length) {
        kind = 'working';
        const names = (S.preview.workingAgents || []).map(agentName).join(' + ') || 'Agent';
        html = `<span class="ps-live-dot is-amber" aria-hidden="true"></span><span class="ps-live-text">${esc(names)} working…</span><span class="ps-live-count">${working.length} mark${working.length === 1 ? '' : 's'}</span>`;
      } else if (resolved.length) {
        kind = 'resolved';
        const by = agentName(resolved[0].resolvedBy || S.preview.lastReloadBy);
        html = `<span class="ps-live-ok" aria-hidden="true">✓</span><button type="button" class="ps-live-text" data-live-open title="Tap for ${esc(by)}'s reply">${esc(by)} · ${resolved.length} resolved</button><button type="button" class="ps-live-clear" data-live-clear="resolved" title="Dismiss the reviewed ✓ marks">Clear ✓</button>`;
      } else if (open.length) {
        kind = 'open';
        html = `<span class="ps-live-dot" aria-hidden="true"></span><span class="ps-live-text">${flash ? esc(flash) : `${open.length} mark${open.length === 1 ? '' : 's'} still open`}</span><button type="button" class="ps-live-clear" data-live-clear="open">Clear</button>`;
      }
    }
    if (el.livePill.__html !== html) {
      el.livePill.__html = html;
      el.livePill.innerHTML = html;
    }
    el.livePill.className = `ps-live-pill${kind ? ` is-${kind}` : ' hidden'}`;
  }

  /* ----- Navigation: in-place hot reload, A | B swap, Before / After peek ----- */

  /** Swap the iframe document without stacking history entries (same-origin proxy → location.replace). */
  function navigateFrame(url) {
    S.ready = false;
    S.anchorRects = {};
    hideHover();
    clearTimeout(S.readyTimer);
    let replaced = false;
    try {
      const w = el.iframe.contentWindow;
      if (w && w.location.origin === location.origin && w.location.href !== 'about:blank') {
        w.location.replace(url);
        replaced = true;
      }
    } catch {
      // Cross-origin or mid-teardown: fall back to src.
    }
    if (!replaced) el.iframe.src = url;
    schedulePaint();
  }

  /** The route a take last showed (proxy URL), else its staged proxy URL. */
  function pageForTake(c) {
    const base = takeProxy(c);
    const prefix = (String(base || '').match(/^(.*?\/__preview\/[^/?#]+)/) || [])[1];
    const last = S.pageUrlBy[c];
    if (last && prefix) {
      try {
        const u = new URL(last, location.origin);
        if (u.origin === location.origin && u.pathname.startsWith(prefix)) return `${u.pathname}${u.search}${u.hash}`;
      } catch {}
    }
    return base;
  }

  /** `preview_reloaded`: remember scroll, bump `_prismRev`, reload in place, restore on preview:ready. */
  function hotReload(rev) {
    const n = Number(rev) || 0;
    if (n <= S.loadedRev) return;
    S.loadedRev = n;
    if (!S.open || !isWeb()) return;
    setPeek(false);
    S.restore = { x: S.page.scrollX, y: S.page.scrollY, ratio: null, until: Date.now() + 6000, n: 0 };
    el.frame.classList.add('is-reloading');
    showStatus('loading', 'Hot-reloading…');
    navigateFrame(withRev(pageForTake(S.contender), n));
  }

  /** `A | B`: swap takes keeping the relative scroll position; each take keeps its own marks / pins / Before. */
  function switchTake(c) {
    if (!hasB() || (c !== 'A' && c !== 'B') || c === S.contender) return;
    hideNote();
    hideCard();
    closeMenu();
    setPeek(false);
    const ih = S.page.innerH || S.layout.lh || 0;
    const ratio = S.docH > ih + 4 ? clamp(S.page.scrollY / (S.docH - ih), 0, 1) : null;
    S.restore = { x: 0, y: S.page.scrollY, ratio, until: Date.now() + 6000, n: 0 };
    if (S.page.url) S.pageUrlBy[S.contender] = S.page.url;
    S.contender = c;
    S.page = { url: '', route: '', scrollX: 0, scrollY: 0, innerW: S.page.innerW, innerH: S.page.innerH };
    S.docH = 0;
    el.frame.classList.add('is-swapping');
    showStatus('loading', `Take ${c}…`);
    navigateFrame(withRev(pageForTake(c), S.loadedRev));
    paintNow();
    syncChrome();
  }

  function hasAnyBefore() {
    if (!isWeb() || !S.preview) return false;
    return Boolean(S.preview.beforeSnapshotUrl || S.preview.beforeSnapshotUrlB);
  }

  function beforeUrl() {
    if (!isWeb() || !S.preview) return null;
    return (S.contender === 'B' ? S.preview.beforeSnapshotUrlB : S.preview.beforeSnapshotUrl) || null;
  }

  /** Overlay the clean 2x pre-edit shot for the active take (instant: the image is preloaded). */
  function setPeek(on) {
    const url = beforeUrl();
    const next = Boolean(on && url);
    if (next && el.beforeImg.getAttribute('src') !== url) el.beforeImg.src = url;
    if (!next) S.peekHeld = false;
    if (next === S.peek) return;
    S.peek = next;
    el.before.classList.toggle('hidden', !next);
    el.root.classList.toggle('is-peeking', next);
    el.beforeBtn.setAttribute('aria-pressed', String(next));
    el.beforeBtn.classList.toggle('is-on', next);
  }

  function flashLive(text, ms = 4000) {
    S.liveFlash = { text, until: Date.now() + ms };
    renderLivePill();
    setTimeout(renderLivePill, ms + 50);
  }

  /** Merge the server's view of the staged preview (SSE, channel_updated, or a POST reply) into the session. */
  function mergePreview(p) {
    if (!p || !S.preview || p.id !== S.preview.id) return false;
    const keys = ['title', 'contenderB', 'preflightPins', 'livingMarks', 'livingMarksMessageId', 'workingAgents', 'revision',
      'beforeSnapshotUrl', 'beforeSnapshotUrlB', 'lastReloadSummary', 'lastReloadBy', 'lastReloadedAt'];
    const next = { ...S.preview };
    for (const k of keys) if (Object.prototype.hasOwnProperty.call(p, k)) next[k] = p[k];
    S.preview = next;
    return true;
  }

  /** After pins change: drop drafts for pins that vanished or were just answered; close a stale card. */
  function prunePinDrafts(answeredIds = null) {
    const pins = Array.isArray(S.preview?.preflightPins) ? S.preview.preflightPins : [];
    for (const id of [...S.pinReplies.keys()]) {
      if (!pins.some((p) => p.id === id) || (answeredIds && answeredIds.has(id))) S.pinReplies.delete(id);
    }
    if (S.card?.type === 'pin' && !cardPin()) hideCard();
  }

  /** Stage B SSE frames forwarded by the Floor (`preview_marks_status` · `preview_reloaded` · `preview_pins_updated`). */
  function onPreviewEvent(type, data) {
    if (!data || typeof data !== 'object' || !S.open || !S.preview) return;
    if (data.channelId && data.channelId !== S.channelId) return;
    const p = S.preview;
    if (type === 'preview_marks_status') {
      mergePreview({
        id: p.id,
        livingMarks: Array.isArray(data.livingMarks) ? data.livingMarks : p.livingMarks,
        workingAgents: data.status === 'working' && Array.isArray(data.agents) ? data.agents : [],
        ...(data.messageId ? { livingMarksMessageId: data.messageId } : {}),
      });
      if (data.status === 'idle') {
        const names = (p.workingAgents || []).map(agentName).join(' + ');
        flashLive(`${names || 'Agent'} finished · no reload yet`);
      }
    } else if (type === 'preview_reloaded') {
      mergePreview({
        id: p.id,
        livingMarks: Array.isArray(data.livingMarks) ? data.livingMarks : p.livingMarks,
        workingAgents: [],
        ...(Number(data.revision) > 0 ? { revision: Number(data.revision) } : {}),
        beforeSnapshotUrl: data.beforeSnapshotUrl ?? p.beforeSnapshotUrl,
        beforeSnapshotUrlB: data.beforeSnapshotUrlB ?? p.beforeSnapshotUrlB,
        lastReloadSummary: data.summary ?? p.lastReloadSummary,
        lastReloadBy: data.by || p.lastReloadBy,
        lastReloadedAt: data.lastReloadedAt || p.lastReloadedAt,
      });
      hotReload(data.revision);
      if (S.card) renderCard();
    } else if (type === 'preview_pins_updated') {
      if (Array.isArray(data.pins)) mergePreview({ id: p.id, preflightPins: data.pins });
      const answered = Array.isArray(data.answered) ? new Set(data.answered.map((a) => a.id)) : null;
      prunePinDrafts(answered);
      if (S.card) renderCard();
    } else {
      return;
    }
    pruneLiving();
    sendAnchors();
    paintNow();
    syncChrome();
  }

  /* ----- chrome ----- */

  function syncChrome() {
    // Send (N) = drafts on BOTH takes + answered M1/M2/M3 pin replies (one unified remix packet).
    const n = sendCount();
    let label = `Send (${n})`;
    if (S.sending) {
      label = S.sendPhase === 'capture'
        ? '<span class="ps-send-long">Capturing 2x crops…</span><span class="ps-send-short">Capturing…</span>'
        : 'Sending…';
    }
    if (el.sendLabel.__label !== label) {
      el.sendLabel.__label = label;
      el.sendLabel.innerHTML = label;
    }
    el.sendBtn.disabled = !n || S.sending;
    el.sendBtn.classList.toggle('is-capturing', S.sending && S.sendPhase === 'capture');
    el.undoBtn.disabled = !S.marks.some(onTake) || S.sending;
    const ab = hasB();
    const anyBefore = hasAnyBefore();
    const allPins = isWeb() && Array.isArray(S.preview?.preflightPins) ? S.preview.preflightPins : [];
    const takePins = pinList();
    el.subbar.classList.toggle('hidden', !(ab || anyBefore || allPins.length > 0));
    el.abSeg.classList.toggle('hidden', !ab);
    if (ab) {
      el.abLabelA.textContent = S.preview?.title || 'Take A';
      el.abLabelB.textContent = S.preview?.contenderB?.title || 'Take B';
    }
    for (const btn of el.abSeg.querySelectorAll('[data-ps-take]')) {
      const take = btn.dataset.psTake;
      btn.setAttribute('aria-pressed', String(take === S.contender));
      const count = S.marks.filter((m) => takeOf(m) === take).length;
      btn.classList.toggle('has-marks', ab && count > 0);
      if (ab) btn.title = `Take ${take} · ${take === 'B' ? S.preview.contenderB.title : S.preview.title} (${take === 'B' ? '2' : '1'})${count ? ` · ${count} mark${count === 1 ? '' : 's'}` : ''}`;
    }
    // Keep Before in a fixed slot whenever either take has a Before shot so A | B never jumps horizontally!
    const bu = beforeUrl();
    el.beforeBtn.classList.toggle('hidden', !anyBefore);
    el.beforeBtn.disabled = !bu;
    el.beforeBtn.title = bu ? 'Before / After peek (hold Space)' : `No Before shot on Take ${S.contender} yet`;
    if (bu && el.beforeImg.getAttribute('src') !== bu) el.beforeImg.src = bu; // preload: the flip is instant
    if (!bu && S.peek) setPeek(false);
    el.beforeBtn.setAttribute('aria-pressed', String(S.peek));
    // Keep Pins toggle in a fixed slot whenever pins exist on this preview
    el.pinsToggle.classList.toggle('hidden', !allPins.length);
    if (allPins.length) {
      const visible = !S.pinsHidden;
      el.pinsToggle.textContent = visible ? `Pins (${takePins.length})` : `Pins off`;
      el.pinsToggle.setAttribute('aria-pressed', String(visible));
      el.pinsToggle.classList.toggle('is-on', visible && takePins.length > 0);
      el.pinsToggle.title = visible ? 'Hide agent pins on screen' : 'Show agent pins on screen';
    }
    renderLivePill();
    el.root.dataset.kind = S.preview?.kind || '';
    el.root.dataset.mode = S.mode;
    el.root.classList.toggle('is-bar-hidden', S.barHidden);
    el.capsule.setAttribute('aria-hidden', String(S.barHidden));
    el.capsule.inert = S.barHidden;
    el.showBtn.tabIndex = S.barHidden ? 0 : -1;
    el.showCount.textContent = n ? String(n) : '';
    el.viewportSeg.classList.toggle('hidden', !isWeb());
    for (const btn of el.viewportSeg.querySelectorAll('[data-ps-viewport]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.psViewport === S.viewport));
    }
    for (const btn of el.capsule.querySelectorAll('[data-ps-mode]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.psMode === S.mode));
    }
    if (S.preview) {
      const takeB = S.contender === 'B' && ab ? S.preview.contenderB : null;
      el.titleText.textContent = (takeB ? takeB.title : S.preview.title) || (isImage() ? 'Image' : 'Live preview');
      el.titleBtn.title = isWeb() ? `${takeB ? takeB.url : S.preview.url} · tap to switch preview` : 'Tap to switch preview';
    }
    if (S.menuOpen) {
      renderMenu();
      positionMenu();
    }
  }

  function setMode(mode) {
    if (!MODES.includes(mode)) return;
    S.mode = mode;
    if (mode === 'browse') hideHover();
    sendConfig();
    syncChrome();
  }

  /** ▢ Mark / ↗ Arrow are toggles: tapping the lit one drops straight back to browse (thumb scrolls again). */
  function toggleMode(mode) {
    setMode(S.mode === mode ? 'browse' : mode);
  }

  /** ⌄ tucks the whole thumb bar into a tiny corner pill for a clean full-screen look (S Pen still marks). */
  function setBarHidden(hidden) {
    if (S.barHidden === hidden) return;
    S.barHidden = hidden;
    closeMenu();
    syncChrome();
    if (isImage()) layout();
    paintNow();
    const target = hidden ? el.showBtn : el.hideBtn;
    try { target.focus({ preventScroll: true }); } catch {}
  }

  function setViewport(vp) {
    if (!VIEWPORTS[vp] || vp === S.viewport) return;
    S.viewport = vp;
    localStorage.setItem(LS_VIEWPORT, vp);
    hideHover();
    layout();
    syncChrome();
    paintNow();
  }

  function showStatus(kind, text = '') {
    if (!kind) {
      el.status.className = 'ps-status hidden';
      el.status.innerHTML = '';
      return;
    }
    el.status.className = `ps-status is-${kind}`;
    if (kind === 'loading') {
      el.status.innerHTML = `<span class="ps-spinner" aria-hidden="true"></span><span>${esc(text || 'Connecting The Prism…')}</span>`;
    } else if (kind === 'error') {
      el.status.innerHTML = `<div class="ps-status-card"><strong>Preview unavailable</strong><span>${esc(text)}</span><div class="ps-status-actions"><button type="button" class="ps-btn" data-ps-retry>Retry</button><button type="button" class="ps-btn" data-ps-switch>Switch preview</button></div></div>`;
    } else {
      el.status.innerHTML = `<span>${esc(text)}</span>`;
    }
  }

  /** Touch devices only, first few opens only, gone in ~2s. Desktop mouse never sees it. */
  function showCue() {
    clearTimeout(S.cueTimer);
    el.cue.classList.add('hidden');
    if (!coarse) return;
    const seen = Number(localStorage.getItem(LS_CUE)) || 0;
    if (seen >= 3) return;
    localStorage.setItem(LS_CUE, String(seen + 1));
    el.cue.textContent = 'S Pen: tap = pin · drag = box';
    el.cue.classList.remove('is-fading');
    el.cue.classList.remove('hidden');
    S.cueTimer = setTimeout(hideCue, 2200);
  }

  function hideCue() {
    if (el.cue.classList.contains('hidden')) return;
    clearTimeout(S.cueTimer);
    el.cue.classList.add('is-fading');
    S.cueTimer = setTimeout(() => el.cue.classList.add('hidden'), 260);
  }

  /* ----- 1-tap wake menu ----- */

  function menuItems() {
    const ch = channel();
    const agents = getAgents() || {};
    if (!ch) return [];
    if (ch.kind === 'room') {
      const items = [{ label: 'Post only', speak: [], hint: 'Ctrl+↵' }];
      for (const id of ch.members || []) {
        const a = agents[id];
        if (a && !a.disabled) items.push({ label: `Wake ${a.name}`, name: a.name, speak: [id], color: a.color });
      }
      return items;
    }
    const a = agents[ch.agentId];
    const items = [];
    if (a && !a.disabled) items.push({ label: `Send to ${a.name}`, name: a.name, speak: [ch.agentId], color: a.color, hint: 'Ctrl+↵' });
    items.push({ label: 'Post only', speak: [], hint: items.length ? '' : 'Ctrl+↵' });
    return items;
  }

  function renderMenu() {
    const items = menuItems();
    el.sendMenu.innerHTML = items.map((it, i) => `
      <button type="button" class="ps-menu-item" role="menuitem" data-ps-speak="${i}">
        <span class="ps-menu-dot${it.color ? '' : ' is-hollow'}"${it.color ? ` style="background:${esc(it.color)}"` : ''}></span>
        <span class="ps-menu-label">${esc(it.label)}</span>
        ${it.hint ? `<span class="ps-menu-hint">${esc(it.hint)}</span>` : ''}
      </button>`).join('');
    el.sendMenu.__items = items;
  }

  /** Wake menu pops ABOVE the Send pill, centred on it and clamped inside the screen (never clips off the bottom). */
  function positionMenu() {
    if (!S.menuOpen) return;
    const rr = el.root.getBoundingClientRect();
    const br = el.sendBtn.getBoundingClientRect();
    const topFloor = el.topbar ? el.topbar.getBoundingClientRect().bottom : rr.top;
    el.sendMenu.style.maxHeight = `${Math.max(96, Math.floor(br.top - topFloor - 16))}px`;
    const mw = el.sendMenu.offsetWidth;
    const left = clamp(br.left + br.width / 2 - mw / 2 - rr.left, 8, Math.max(8, rr.width - mw - 8));
    Object.assign(el.sendMenu.style, {
      left: `${Math.round(left)}px`,
      right: 'auto',
      top: 'auto',
      bottom: `${Math.round(rr.bottom - br.top + 8)}px`,
    });
  }

  function openMenu() {
    saveCard();
    if (!sendCount() || S.sending) return;
    hideNote();
    hideCard();
    S.menuOpen = true;
    renderMenu();
    el.sendMenu.classList.remove('hidden');
    positionMenu();
    el.sendBtn.setAttribute('aria-expanded', 'true');
    el.sendMenu.querySelector('.ps-menu-item')?.focus({ preventScroll: true });
  }

  function closeMenu() {
    if (!S.menuOpen) return;
    S.menuOpen = false;
    el.sendMenu.classList.add('hidden');
    el.sendBtn.setAttribute('aria-expanded', 'false');
  }

  /** Ctrl+Enter: DM -> Send to <Agent>; Room -> Post only (no surprise wakes). */
  function defaultSubmit() {
    saveCard();
    if (!sendCount()) return;
    const first = menuItems()[0];
    submit(first ? first.speak : []);
  }

  /* ----- submit ----- */

  function serializeMark(m) {
    const out = {
      id: m.id,
      kind: m.kind,
      color: m.color,
      note: m.note || '',
      dom: m.dom,
      targetDom: m.targetDom,
      pageUrl: stripRev(m.pageUrl), // the hot-reload cache-buster never reaches agents or the capture
      scrollX: m.scrollX,
      scrollY: m.scrollY,
      rect: m.rect,
      pageRect: m.pageRect,
      points: m.pts.map((p) => ({ x: p.x, y: p.y })),
    };
    if (m.contender === 'A' || m.contender === 'B') out.contender = m.contender;
    return out;
  }

  function viewportPayload() {
    if (isImage()) return { width: S.image.nw, height: S.image.nh, label: 'Image' };
    return {
      width: S.page.innerW || S.layout.lw,
      height: S.page.innerH || S.layout.lh,
      dpr: window.devicePixelRatio || 1,
      label: S.viewport === 'phone' ? 'Phone' : 'Desktop',
    };
  }

  /** Base image + every rounded box, pin, arrow (+ head), and `#n` badge flattened into one PNG. */
  function renderSnapshot() {
    const img = el.image;
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh) return null;
    const k = Math.min(1, 2560 / Math.max(nw, nh));
    const cw = Math.max(1, Math.round(nw * k));
    const chh = Math.max(1, Math.round(nh * k));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = chh;
    const g = canvas.getContext('2d');
    g.drawImage(img, 0, 0, cw, chh);
    // Ink + badges scale with the image so they stay legible in the feed thumbnail.
    const unit = clamp(Math.max(cw, chh) / 420, 1.4, 6);
    const lw = 3.4 * unit;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    S.marks.forEach((m, i) => {
      const color = COLORS[m.color];
      const pts = m.pts.map((p) => ({ x: p.x * k, y: p.y * k }));
      g.strokeStyle = color;
      g.fillStyle = color;
      if (m.kind === 'pin') {
        g.lineWidth = lw * 0.75;
        g.beginPath();
        g.arc(pts[0].x, pts[0].y, 9 * unit, 0, Math.PI * 2);
        g.stroke();
        g.beginPath();
        g.arc(pts[0].x, pts[0].y, 3 * unit, 0, Math.PI * 2);
        g.fill();
      } else if (m.kind === 'box') {
        const b = bboxOf(pts);
        const path = new Path2D();
        if (typeof path.roundRect === 'function') path.roundRect(b.minX, b.minY, Math.max(1, b.width), Math.max(1, b.height), 6 * unit);
        else path.rect(b.minX, b.minY, Math.max(1, b.width), Math.max(1, b.height));
        g.fillStyle = 'rgba(195, 224, 74, 0.10)';
        g.fill(path);
        g.globalAlpha = 0.28;
        g.lineWidth = lw * 2;
        g.stroke(path);
        g.globalAlpha = 1;
        g.lineWidth = Math.max(2, lw * 0.6);
        g.stroke(path);
      } else {
        const path = new Path2D(smoothPath(pts));
        g.globalAlpha = 0.28;
        g.lineWidth = lw * 2.6;
        g.stroke(path);
        g.globalAlpha = 1;
        g.lineWidth = lw;
        g.stroke(path);
        if (m.kind === 'arrow') g.fill(new Path2D(arrowHeadPath(pts, 15 * unit)));
      }
      const b = badgeAnchor(m.kind, pts, unit);
      const label = `#${i + 1}`;
      g.font = `800 ${Math.round(12 * unit)}px Inter, "Segoe UI", system-ui, sans-serif`;
      const bh = 20 * unit;
      const bw = Math.max(bh, g.measureText(label).width + 12 * unit);
      // Boxes wear the badge on their top-right corner, inside the right edge; others centre on the anchor.
      const bx = clamp(m.kind === 'box' ? b.x - bw - 4 * unit : b.x - bw / 2, 2, cw - bw - 2);
      const by = clamp(b.y - bh / 2, 2, chh - bh - 2);
      g.beginPath();
      if (typeof g.roundRect === 'function') g.roundRect(bx, by, bw, bh, bh / 2);
      else g.rect(bx, by, bw, bh);
      g.fillStyle = color;
      g.fill();
      g.lineWidth = 1.5 * unit;
      g.strokeStyle = 'rgba(13, 14, 17, 0.85)';
      g.stroke();
      g.fillStyle = '#111214';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(label, bx + bw / 2, by + bh / 2 + 0.5 * unit);
    });
    let url = canvas.toDataURL('image/png');
    if (url.length > 13_000_000) url = canvas.toDataURL('image/jpeg', 0.9); // stay under the 10 MB attachment cap
    return url;
  }

  /** `3 marks + 1 pin reply` */
  function packetText(markCount, replyCount) {
    const bits = [];
    if (markCount) bits.push(`${markCount} mark${markCount === 1 ? '' : 's'}`);
    if (replyCount) bits.push(`${replyCount} pin repl${replyCount === 1 ? 'y' : 'ies'}`);
    return bits.join(' + ') || 'Nothing';
  }

  /**
   * One unified packet: drafts from Take A AND Take B (each tagged `contender`) + pin replies, with
   * `captureCrops: true` for live pages.
   *   - Post only  → closes The Prism back to the room ("N marks posted · 2x crops attached").
   *   - Wake/Send  → The Prism stays open; the sent drafts become Living Marks pulsing amber in place.
   */
  async function submit(speak) {
    saveCard();
    if (S.sending || !sendCount() || !S.preview) return;
    const chId = S.channelId || getChannel()?.id;
    if (!chId) return;
    hideNote();
    hideCard();
    closeMenu();
    const items = menuItems();
    const wake = Array.isArray(speak) && speak.length > 0;
    const web = isWeb();
    const sent = S.marks.slice();
    const replies = [...S.pinReplies.values()];
    S.sending = true;
    S.sendPhase = web && sent.length ? 'capture' : 'send';
    // Pre-stage geometry so the `working` SSE frame (it can beat the POST reply) already draws in place.
    if (wake) for (const m of sent) livingGeo.set(m.id, m);
    syncChrome();
    let res = null;
    try {
      const pageA = S.contender === 'A' ? (S.page.url || S.pageUrlBy.A) : S.pageUrlBy.A;
      const body = {
        marks: sent.map(serializeMark),
        previewTitle: S.preview.title,
        previewUrl: web ? stripRev(pageA || S.preview.proxyUrl || S.preview.url) : (S.preview.url || S.preview.imageUrl),
        viewport: viewportPayload(),
        speak,
      };
      if (web) body.captureCrops = true;
      if (replies.length) body.pinReplies = replies.map((r) => ({ id: r.id, label: r.label, reply: r.reply }));
      if (isImage() && sent.length) {
        const snap = renderSnapshot();
        if (snap) body.snapshotBase64 = snap;
      }
      res = await api(`/api/channels/${encodeURIComponent(chId)}/preview/marks`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
    } catch (err) {
      if (wake) for (const m of sent) livingGeo.delete(m.id);
      S.sending = false;
      S.sendPhase = '';
      syncChrome();
      toast(err.message || 'Send failed');
      return;
    }
    const woke = (res.queued || []).map((id) => items.find((it) => it.speak[0] === id)?.name || agentName(id));
    // Anything drawn / typed while the packet was in flight stays as a draft.
    const sentIds = new Set(sent.map((m) => m.id));
    S.marks = S.marks.filter((m) => !sentIds.has(m.id));
    for (const r of replies) {
      if (S.pinReplies.get(r.id)?.reply === r.reply) S.pinReplies.delete(r.id);
    }
    S.stash.delete(stashKey());
    if (res.preview) mergePreview(res.preview);
    if (wake && Array.isArray(res.livingMarks) && res.livingMarks.length) {
      mergePreview({ id: S.preview.id, livingMarks: res.livingMarks, workingAgents: res.queued || [], livingMarksMessageId: res.message?.id || S.preview.livingMarksMessageId });
    }
    const live = new Set(livingList().map((lm) => lm.id));
    for (const m of sent) if (!live.has(m.id)) livingGeo.delete(m.id);
    pruneLiving();
    const shots = (res.capture?.crops?.length || 0) + (res.capture?.annotated?.length || 0);
    let extra = '';
    if (shots) extra = ' · 2x crops attached';
    else if (res.captureWarning) extra = ' · 2x capture skipped';
    else if (res.attachment && isImage()) extra = ' · snapshot attached';
    const what = packetText(sent.length, replies.length);
    S.sending = false;
    S.sendPhase = '';
    if (!wake) {
      close();
      toast(`${what} posted${extra}`);
      return;
    }
    sendAnchors();
    paintNow();
    syncChrome();
    toast(`${what} sent${woke.length ? ` · waking ${woke.join(', ')}` : ''}${extra}`);
  }

  /* ----- open / close ----- */

  const stashKey = () => (S.preview ? `${S.channelId}::${S.preview.id}` : '');

  function resetSession() {
    clearMarkNodes();
    clearPinNodes();
    clearLive();
    hideHover();
    hideNote();
    hideCard();
    closeMenu();
    setPeek(false);
    showStatus(null);
    S.drawing = null;
    S.ready = false;
    S.anchorRects = {};
    S.page = { url: '', route: '', scrollX: 0, scrollY: 0, innerW: 0, innerH: 0 };
    S.image = { nw: 0, nh: 0 };
    S.restore = null;
    S.pendingPin = null;
    S.liveFlash = null;
    S.docH = 0;
    el.frame.classList.remove('is-swapping', 'is-reloading');
    el.beforeImg.removeAttribute('src');
    livingViews.clear();
    clearTimeout(S.readyTimer);
  }

  function stashSession() {
    if (S.preview) S.stash.set(stashKey(), { marks: S.marks, pinReplies: new Map(S.pinReplies) });
  }

  function loadWeb() {
    showStatus('loading');
    S.ready = false;
    el.iframe.src = withRev(pageForTake(S.contender), S.loadedRev);
  }

  function open(preview) {
    if (!preview || (preview.kind === 'web' && !preview.proxyUrl) || (preview.kind === 'image' && !preview.imageUrl)) {
      toast('That preview is no longer available');
      return;
    }
    if (S.open && S.preview) stashSession();
    closeLauncher();
    resetSession();
    S.channelId = getChannel()?.id || null;
    S.preview = { ...preview }; // own copy: the Floor patches channel.activePreview in place
    const stashed = S.stash.get(stashKey());
    S.marks = stashed?.marks || [];
    S.pinReplies = new Map(stashed?.pinReplies || []);
    S.contender = 'A';
    S.pageUrlBy = { A: '', B: '' };
    S.loadedRev = Number(preview.revision) || 1;
    S.peek = false;
    S.pinsHidden = false;
    // Every open starts in browse with nothing lit and the thumb bar up: a stale ▢ Mark from an earlier
    // session must never turn your first thumb-scroll into ink.
    S.mode = 'browse';
    S.color = 'lime';
    S.barHidden = false;
    S.sentScale = 0;
    S.open = true;
    el.root.classList.remove('hidden');
    document.body.classList.add('preview-studio-open');
    if (el.app) el.app.inert = true;
    syncChrome();
    if (isWeb()) {
      el.image.removeAttribute('src');
      loadWeb();
    } else {
      el.iframe.src = 'about:blank';
      showStatus('loading', 'Loading image…');
      el.image.src = preview.imageUrl;
    }
    layout();
    paintNow();
    showCue();
    el.closeBtn.focus({ preventScroll: true });
  }

  function close() {
    if (!S.open) return;
    stashSession(); // an accidental close never loses ink (or pin replies)
    resetSession();
    S.open = false;
    renderLivePill();
    el.iframe.src = 'about:blank';
    el.root.classList.add('hidden');
    document.body.classList.remove('preview-studio-open');
    if (el.app) el.app.inert = false;
    closeLauncher();
    document.getElementById('preview-btn')?.focus({ preventScroll: true });
  }

  /**
   * channel_updated: merge pins / living marks / Before shots / contenders into the open session, and
   * hot-reload if the revision moved (fallback for a missed `preview_reloaded` frame).
   */
  function syncChannel(ch) {
    if (!S.open || !ch || ch.id !== S.channelId) return;
    const p = ch.activePreview;
    if (!p || !S.preview || p.id !== S.preview.id) {
      syncChrome();
      return;
    }
    const sig = (x) => JSON.stringify([x.preflightPins, x.livingMarks, x.contenderB?.id]);
    const before = sig(S.preview);
    mergePreview(p);
    if (S.contender === 'B' && !hasB()) {
      S.contender = 'A';
      if (isWeb()) loadWeb();
    }
    prunePinDrafts();
    pruneLiving();
    if (sig(S.preview) !== before) sendAnchors();
    if ((Number(p.revision) || 0) > S.loadedRev) hotReload(p.revision);
    if (S.card) renderCard();
    paintNow();
    syncChrome();
  }

  async function stagePreview(body) {
    const ch = channel();
    if (!ch) {
      toast('Pick a room or DM first');
      return null;
    }
    const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/preview`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (res.channel) onChannel(res.channel);
    return res.preview;
  }

  /** Stage a live page (plus an optional competing Take B) and open The Prism on it. */
  async function stageWeb(url, title = '', urlB = '') {
    try {
      const preview = await stagePreview({ url, ...(title ? { title } : {}), ...(urlB ? { contenderBUrl: urlB } : {}) });
      if (preview) open(preview);
      return Boolean(preview);
    } catch (err) {
      toast(err.message || 'Could not stage that preview');
      return false;
    }
  }

  async function markUpImage(imageUrl, title = '') {
    try {
      const preview = await stagePreview({ kind: 'image', imageUrl, title: title || 'Image markup' });
      if (preview) open(preview);
    } catch (err) {
      toast(err.message || 'Could not open that image');
    }
  }

  async function clearPreview() {
    const ch = channel();
    if (!ch) return;
    try {
      const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/preview`, { method: 'DELETE' });
      if (res.channel) onChannel(res.channel);
      closeLauncher();
      close();
      toast('The Prism cleared');
    } catch (err) {
      toast(err.message);
    }
  }

  /** A room card (`msg.preview`): reopen the staged target, re-staging it if the room has moved on. */
  function openFromMessage(preview) {
    if (!preview) return;
    const active = getChannel()?.activePreview;
    if (active && active.id === preview.id) open(active);
    else if (preview.kind === 'image') markUpImage(preview.imageUrl, preview.title);
    else stageWeb(preview.url, preview.title, preview.contenderB?.url || '');
  }

  /** Top-bar `Prism`: straight into The Prism when staged, else The Prism launcher popover. */
  function launch(anchorEl) {
    const active = getChannel()?.activePreview;
    if (active) open(active);
    else if (L.open && L.anchor === anchorEl) closeLauncher();
    else openLauncher(anchorEl);
  }

  /* ----- The Prism launcher popover (auto-discovery + local URL + optional Compare B) ----- */

  function setCompare(on) {
    L.compare = Boolean(on);
    el.launchCompare.classList.toggle('hidden', !L.compare);
    el.launchTakeA.classList.toggle('hidden', !L.compare);
    el.launchCompareToggle.textContent = L.compare ? '− Single preview' : '+ Compare B (A | B)';
    el.launchCompareToggle.setAttribute('aria-expanded', String(L.compare));
    el.launchUrl.setAttribute('aria-label', L.compare ? 'Take A URL' : 'Local preview URL (Take A)');
    if (!L.compare) el.launchUrlB.value = '';
    if (L.open) {
      renderLauncher();
      positionLauncher();
    }
  }

  function positionLauncher() {
    if (!L.open || !L.anchor) return;
    const vw = window.innerWidth;
    const r = L.anchor.getBoundingClientRect();
    const width = Math.min(380, vw - 16);
    const rightSide = r.left + r.width / 2 > vw / 2;
    const left = clamp(rightSide ? r.right - width : r.left, 8, vw - width - 8);
    const top = Math.round(r.bottom + 6);
    Object.assign(el.launcher.style, {
      left: `${Math.round(left)}px`,
      top: `${top}px`,
      width: `${width}px`,
      maxHeight: `${Math.max(160, window.innerHeight - top - 8)}px`,
    });
  }

  function chipHtml(t, active) {
    const title = t.title || t.label || hostLabel(t.url);
    const port = t.port ? `:${t.port}` : hostLabel(t.url);
    let sub = '';
    if (t.self) sub = 'this Floor';
    else if (t.source === 'staged' && t.channelName) sub = `#${t.channelName}`;
    else if (t.title && t.label && t.label !== t.title && !String(t.label).includes(String(t.port))) sub = t.label;
    return `<button type="button" class="pv-chip${active && active.url === t.url ? ' is-active' : ''}" data-pv-url="${esc(t.url)}" data-pv-title="${esc(title)}" title="${esc(t.url)}">
      <span class="pv-chip-dot" aria-hidden="true"></span>
      <span class="pv-chip-title">${esc(title)}</span>
      ${sub ? `<span class="pv-chip-sub">${esc(sub)}</span>` : ''}
      <span class="pv-chip-port">${esc(port)}</span>
    </button>`;
  }

  function renderLauncher() {
    const active = getChannel()?.activePreview || null;
    const parts = [];
    if (active) {
      const showing = S.open && S.preview?.id === active.id;
      parts.push(`
        <div class="pv-current">
          <span class="pv-current-dot" aria-hidden="true"></span>
          <span class="pv-current-meta">
            <span class="pv-current-label">${showing ? 'Showing' : 'Staged'}${active.contenderB ? ' · A | B' : ''}</span>
            <span class="pv-current-title">${esc(active.contenderB ? `${active.title} vs ${active.contenderB.title}` : active.title)}</span>
          </span>
          ${showing ? '' : '<button type="button" class="pv-mini-btn is-lime" data-pv-open>Open</button>'}
          <button type="button" class="pv-mini-btn is-danger" data-pv-clear>Clear</button>
        </div>`);
    }
    parts.push(`<div class="pv-section-label">Live on this PC${L.compare ? '<span class="pv-section-hint">tap fills A, then B</span>' : ''}</div>`);
    if (L.loading && !L.targets) {
      parts.push('<div class="pv-empty"><span class="ps-spinner" aria-hidden="true"></span>Scanning local ports…</div>');
    } else if (L.error && !L.targets) {
      parts.push(`<div class="pv-empty">Scan failed: ${esc(L.error)}</div>`);
    } else {
      const seen = new Set();
      const list = (L.targets || []).filter((t) => {
        const key = String(t.url || '').replace(/\/$/, '');
        if (!t.url || seen.has(key)) return false;
        seen.add(key);
        return true;
      }).sort((a, b) => Number(Boolean(a.self)) - Number(Boolean(b.self)));
      parts.push(list.length
        ? `<div class="pv-chips">${list.map((t) => chipHtml(t, active)).join('')}</div>`
        : '<div class="pv-empty">No live previews on the usual ports — paste a local URL below.</div>');
    }
    el.launchBody.innerHTML = parts.join('');
    el.launchRefresh.classList.toggle('is-spinning', L.loading);
  }

  async function scan() {
    const seq = ++L.seq;
    L.loading = true;
    L.error = null;
    renderLauncher();
    try {
      const data = await api('/api/preview/discover');
      if (seq !== L.seq) return;
      L.targets = Array.isArray(data.targets) ? data.targets : [];
    } catch (err) {
      if (seq !== L.seq) return;
      L.error = err.message;
    }
    L.loading = false;
    if (L.open) renderLauncher();
  }

  function openLauncher(anchorEl) {
    if (!getChannel()) {
      toast('Pick a room or DM first');
      return;
    }
    L.open = true;
    L.anchor = anchorEl || null;
    el.launcher.classList.remove('hidden');
    anchorEl?.setAttribute('aria-expanded', 'true');
    renderLauncher();
    positionLauncher();
    if (!coarse) el.launchUrl.focus({ preventScroll: true });
    scan();
  }

  function closeLauncher() {
    if (!L.open) return;
    L.open = false;
    L.anchor?.setAttribute('aria-expanded', 'false');
    el.launcher.classList.add('hidden');
  }

  /* ----- wiring ----- */

  function wire() {
    window.addEventListener('message', onMessage);

    el.closeBtn.addEventListener('click', close);
    el.titleBtn.addEventListener('click', () => {
      if (L.open && L.anchor === el.titleBtn) closeLauncher();
      else openLauncher(el.titleBtn);
    });
    el.undoBtn.addEventListener('click', undo);
    el.sendBtn.addEventListener('click', () => (S.menuOpen ? closeMenu() : openMenu()));
    el.sendMenu.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ps-speak]');
      const it = btn && el.sendMenu.__items?.[Number(btn.dataset.psSpeak)];
      if (it) submit(it.speak);
    });
    el.viewportSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ps-viewport]');
      if (btn) setViewport(btn.dataset.psViewport);
    });
    el.capsule.addEventListener('click', (e) => {
      const modeBtn = e.target.closest('[data-ps-mode]');
      if (modeBtn) toggleMode(modeBtn.dataset.psMode);
    });
    el.hideBtn.addEventListener('click', () => setBarHidden(true));
    el.showBtn.addEventListener('click', () => setBarHidden(false));
    el.badges.addEventListener('click', (e) => {
      const badge = e.target.closest('.ps-badge');
      if (!badge) return;
      if (badge.dataset.living) {
        // Emerald ✓ (or amber) living badge: the anchored Agent Reply Card.
        if (S.card?.type === 'living' && S.card.id === badge.dataset.living) hideCard();
        else openCard('living', badge.dataset.living, { focus: !coarse });
        return;
      }
      if (e.target.closest('[data-badge-del]')) deleteMark(badge.dataset.mark);
      else if (S.noteId === badge.dataset.mark) hideNote();
      else openNote(badge.dataset.mark);
    });
    el.pins.addEventListener('click', (e) => {
      const pill = e.target.closest('[data-pin]');
      if (!pill) return;
      if (S.card?.type === 'pin' && S.card.id === pill.dataset.pin) hideCard();
      else openPinCard(pill.dataset.pin);
    });
    el.livePill.addEventListener('click', (e) => {
      const clear = e.target.closest('[data-live-clear]');
      if (clear) {
        clearLiving(clear.dataset.liveClear === 'open' ? 'open' : 'resolved');
        return;
      }
      if (e.target.closest('[data-live-open]')) {
        const list = livingList().filter((lm) => livingState(lm) === 'resolved');
        const here = list.find(onTake) || list[0];
        if (!here) return;
        if (!onTake(here)) switchTake(takeOf(here));
        openCard('living', here.id, { focus: !coarse });
      }
    });
    el.cardClose.addEventListener('click', hideCard);
    el.cardActions.addEventListener('click', (e) => {
      if (e.target.closest('[data-card-prev]')) cyclePin(-1);
      else if (e.target.closest('[data-card-next]')) cyclePin(1);
      else if (e.target.closest('[data-card-save]')) submitCard();
      else if (e.target.closest('[data-card-dismiss-pin]')) {
        const pin = cardPin();
        const chId = S.channelId || getChannel()?.id;
        if (pin && chId) {
          S.pinReplies.delete(pin.id);
          if (Array.isArray(S.preview?.preflightPins)) {
            S.preview.preflightPins = S.preview.preflightPins.filter((x) => x.id !== pin.id);
          }
          hideCard();
          sendAnchors();
          paintNow();
          syncChrome();
          api(`/api/channels/${encodeURIComponent(chId)}/preview/pins?id=${encodeURIComponent(pin.id)}&by=hunter`, { method: 'DELETE' }).catch(() => {});
        }
      }
      else if (e.target.closest('[data-card-clear]')) {
        const lm = cardLiving();
        if (lm) {
          dismissLiving(lm, { persist: true });
          sendAnchors();
          paintNow();
          syncChrome();
        }
      }
    });
    el.cardInput.addEventListener('input', () => {
      if (S.card?.type === 'pin') saveCard();
    });
    el.cardInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.isComposing) {
        e.preventDefault();
        submitCard();
      }
    });
    el.abSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ps-take]');
      if (btn) switchTake(btn.dataset.psTake);
    });
    el.pinsToggle.addEventListener('click', () => {
      S.pinsHidden = !S.pinsHidden;
      if (S.pinsHidden && S.card?.type === 'pin') hideCard();
      paintNow();
      syncChrome();
    });
    el.beforeBtn.addEventListener('click', () => setPeek(!S.peek));
    el.status.addEventListener('click', (e) => {
      if (e.target.closest('[data-ps-retry]') && isWeb()) loadWeb();
      if (e.target.closest('[data-ps-switch]')) openLauncher(el.titleBtn);
    });

    // Note card: Enter saves + closes; ⌨ flips Bluetooth-keyboard <-> touch keyboard / voice.
    el.noteInput.addEventListener('input', saveNote);
    el.noteInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.isComposing) {
        e.preventDefault();
        hideNote();
      }
    });
    el.noteDel.addEventListener('click', () => {
      if (S.noteId) deleteMark(S.noteId);
    });
    // ⌨ touch-keyboard toggle + direct-tap keyboard trigger, shared by the note card and the pin / reply card.
    function wireKbd(input, btn) {
      btn.classList.toggle('hidden', !coarse);
      // Direct finger tap on the input always raises the native keyboard (with built-in mic!)
      input.addEventListener('pointerdown', (e) => {
        if (coarse && e.pointerType !== 'pen' && S.kbd !== 'text') {
          S.kbd = 'text';
          localStorage.setItem(LS_KBD, S.kbd);
          applyKbd();
        }
      });
      btn.addEventListener('click', () => {
        S.kbd = S.kbd === 'text' ? 'none' : 'text';
        localStorage.setItem(LS_KBD, S.kbd);
        applyKbd();
        if (S.kbd === 'text') {
          input.blur();
          setTimeout(() => {
            input.focus({ preventScroll: true });
            try { navigator.virtualKeyboard?.show?.(); } catch {}
          }, 15);
        } else {
          input.blur();
          try { navigator.virtualKeyboard?.hide?.(); } catch {}
        }
      });
    }
    wireKbd(el.noteInput, el.noteKbd);
    wireKbd(el.cardInput, el.cardKbd);

    // Built-in browser SpeechRecognition 🎤 inside the note card AND the pin / reply card (HTTPS / Tailscale Chrome)
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition || null;
    let rec = null;
    let recBtn = null;
    function stopMic() {
      if (recBtn) {
        recBtn.classList.remove('is-listening');
        recBtn.setAttribute('aria-pressed', 'false');
      }
      recBtn = null;
      if (rec) {
        const r = rec;
        rec = null;
        try { r.stop(); } catch {}
      }
    }
    function wireMic(btn, input, onText) {
      if (!btn || !SpeechRec) return;
      btn.classList.remove('hidden');
      btn.addEventListener('click', () => {
        const mine = recBtn === btn;
        if (recBtn) stopMic();
        if (mine) return;
        try {
          const r = new SpeechRec();
          rec = r;
          r.lang = navigator.language || 'en-US';
          r.interimResults = true;
          r.continuous = false;
          const base = input.value.trim();
          recBtn = btn;
          btn.classList.add('is-listening');
          btn.setAttribute('aria-pressed', 'true');
          r.onresult = (ev) => {
            let spoken = '';
            for (let i = 0; i < ev.results.length; i += 1) {
              spoken += ev.results[i][0]?.transcript || '';
            }
            const clean = spoken.trim();
            input.value = base ? `${base} ${clean}` : clean;
            onText();
          };
          r.onerror = (ev) => {
            if (rec === r) stopMic();
            if (ev?.error && ev.error !== 'no-speech' && ev.error !== 'aborted') {
              toast?.(`Voice error: ${ev.error}`);
            }
          };
          r.onend = () => {
            if (rec === r) stopMic();
          };
          r.start();
        } catch (err) {
          stopMic();
          toast?.('Voice dictation unavailable here');
        }
      });
    }
    wireMic(el.noteMic, el.noteInput, saveNote);
    wireMic(el.cardMic, el.cardInput, saveCard);

    // Fullscreen toggle in top bar (hides Android status bar + Chrome bar in landscape!)
    if (el.fsBtn) {
      const canFs = Boolean(document.fullscreenEnabled || el.root?.requestFullscreen);
      el.fsBtn.classList.toggle('hidden', !canFs);
      el.fsBtn.addEventListener('click', async () => {
        try {
          if (document.fullscreenElement) await document.exitFullscreen();
          else await (el.root.requestFullscreen?.() || document.documentElement.requestFullscreen?.());
        } catch {}
      });
      document.addEventListener('fullscreenchange', () => {
        const on = Boolean(document.fullscreenElement);
        el.fsBtn.classList.toggle('is-on', on);
        setTimeout(() => { layout(); paintNow(); }, 60);
      });
    }

    // Image mode capture layer
    el.capture.addEventListener('pointerdown', onCaptureDown);
    el.capture.addEventListener('pointermove', onCaptureMove);
    el.capture.addEventListener('pointerup', onCaptureUp);
    el.capture.addEventListener('pointercancel', onCaptureUp);
    el.capture.addEventListener('contextmenu', (e) => e.preventDefault());

    el.image.addEventListener('load', () => {
      if (!isImage()) return;
      S.image = { nw: el.image.naturalWidth, nh: el.image.naturalHeight };
      showStatus(null);
      layout();
      paintNow();
    });
    el.image.addEventListener('error', () => {
      if (isImage() && el.image.getAttribute('src')) showStatus('error', 'Could not load that image.');
    });

    el.iframe.addEventListener('load', () => {
      if (!S.open || !isWeb() || el.iframe.src === 'about:blank') return;
      let doc = null;
      try { doc = el.iframe.contentDocument; } catch {}
      if (doc && /json/i.test(doc.contentType || '')) {
        let msg = 'The local server did not answer.';
        try { msg = JSON.parse(doc.body.textContent).error || msg; } catch {}
        showStatus('error', msg);
        return;
      }
      clearTimeout(S.readyTimer);
      S.readyTimer = setTimeout(() => {
        if (!S.ready && S.open && isWeb()) showStatus('warn', 'Page loaded · ink bridge not connected yet');
      }, 4500);
    });

    new ResizeObserver(() => {
      if (!S.open) return;
      layout();
      paintNow();
    }).observe(el.stage);

    // Launcher
    el.launchClose.addEventListener('click', closeLauncher);
    el.launchRefresh.addEventListener('click', scan);
    el.launchCompareToggle.addEventListener('click', () => {
      setCompare(!L.compare);
      if (L.compare && !coarse) (el.launchUrl.value.trim() ? el.launchUrlB : el.launchUrl).focus({ preventScroll: true });
    });
    el.launchForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const url = el.launchUrl.value.trim();
      const urlB = L.compare ? el.launchUrlB.value.trim() : '';
      if (!url) {
        el.launchUrl.focus();
        return;
      }
      if (await stageWeb(url, '', urlB)) {
        el.launchUrl.value = '';
        el.launchUrlB.value = '';
        setCompare(false);
      }
    });
    el.launchBody.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-pv-url]');
      if (chip) {
        if (L.compare) {
          // Compare mode: chips fill Take A, then Take B; Launch stages both.
          const target = !el.launchUrl.value.trim() ? el.launchUrl : el.launchUrlB;
          target.value = chip.dataset.pvUrl;
          if (target === el.launchUrlB && !coarse) el.launchForm.querySelector('.pv-go')?.focus({ preventScroll: true });
          return;
        }
        stageWeb(chip.dataset.pvUrl, chip.dataset.pvTitle || '');
        return;
      }
      if (e.target.closest('[data-pv-open]')) {
        const active = getChannel()?.activePreview;
        if (active) open(active);
        return;
      }
      if (e.target.closest('[data-pv-clear]')) clearPreview();
    });

    document.addEventListener('pointerdown', (e) => {
      const t = e.target;
      if (L.open && !el.launcher.contains(t) && !(L.anchor && L.anchor.contains(t))) closeLauncher();
      if (S.menuOpen && !el.sendMenu.contains(t) && !el.sendBtn.contains(t)) closeMenu();
      if (S.noteId && !el.note.contains(t) && !(t instanceof Element && t.closest('.ps-badge'))) hideNote();
      if (S.card && !el.card.contains(t) && !(t instanceof Element && t.closest('.ps-badge, .ps-pfpin, .ps-live-pill'))) hideCard();
    }, true);

    window.addEventListener('resize', () => {
      if (L.open) positionLauncher();
      if (S.menuOpen) positionMenu();
      if (S.card) positionCard();
    });
    window.addEventListener('blur', () => {
      if (S.peekHeld) setPeek(false);
    });
    document.addEventListener('keyup', (e) => {
      if ((e.key === ' ' || e.code === 'Space') && S.peekHeld) {
        e.preventDefault();
        setPeek(false);
      }
    }, true);

    document.addEventListener('keydown', (e) => {
      if (L.open && e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeLauncher();
        return;
      }
      if (!S.open) return;
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        defaultSubmit();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (S.card) hideCard();
        else if (S.noteId) hideNote();
        else if (S.menuOpen) closeMenu();
        else if (S.peek) setPeek(false);
        else close();
        return;
      }
      const t = e.target;
      const typing = t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      // Tab / Shift+Tab glides M1 → M2 → M3 (also from inside a pin reply card).
      if (e.key === 'Tab' && plain && pinList().length && (!typing || (t === el.cardInput && S.card?.type === 'pin'))) {
        e.preventDefault();
        e.stopImmediatePropagation();
        cyclePin(e.shiftKey ? -1 : 1);
        return;
      }
      if (!typing && plain && !e.shiftKey && (e.key === '1' || e.key === '2') && hasB()) {
        e.preventDefault();
        switchTake(e.key === '1' ? 'A' : 'B');
        return;
      }
      // Hold Space: Before / After peek (Bluetooth keyboard, never while typing).
      if (!typing && plain && (e.key === ' ' || e.code === 'Space')) {
        if (!beforeUrl()) return;
        e.preventDefault();
        if (e.repeat) return;
        S.peekHeld = true;
        setPeek(true);
        S.peekHeld = true;
        return;
      }
      if (!typing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        undo();
      }
    }, true);
  }

  wire();
  syncChrome();

  return {
    launch,
    open,
    close,
    openLauncher,
    openFromMessage,
    markUpImage,
    syncChannel,
    onPreviewEvent,
    isOpen: () => S.open,
  };
}
