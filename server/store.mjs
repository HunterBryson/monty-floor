import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AGENTS } from './config.mjs';
import { atomicWriteJson, readJsonFile } from './fsutil.mjs';
import { configDefaultSpec, isApiEligibleClaudeModel } from './models.mjs';

const ID_RE = /^c-[a-z0-9-]+$/;
const VALID_BUCKETS = new Set(['landed', 'tries', 'parked']);

function makeChannelId(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
  const rand = crypto.randomBytes(3).toString('hex').slice(0, 4);
  return `c-${stamp}-${rand}`;
}

function makeStripItem(text, by = 'you', at = new Date().toISOString()) {
  return {
    id: `s-${crypto.randomBytes(3).toString('hex')}`,
    text: String(text || '').trim().slice(0, 240),
    by,
    at,
  };
}

function normalizeStripList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const clean = item.trim().slice(0, 240);
      if (clean) out.push(makeStripItem(clean));
    } else if (item && typeof item === 'object' && typeof item.text === 'string') {
      const clean = item.text.trim().slice(0, 240);
      if (clean) {
        out.push({
          id: item.id || `s-${crypto.randomBytes(3).toString('hex')}`,
          text: clean,
          by: item.by || 'you',
          at: item.at || new Date().toISOString(),
        });
      }
    }
  }
  return out;
}

function normalizeNextDoor(nd) {
  if (!nd || typeof nd !== 'object') return null;
  const targetChannelId = typeof nd.targetChannelId === 'string' && ID_RE.test(nd.targetChannelId)
    ? nd.targetChannelId
    : null;
  if (!targetChannelId) return null;
  const targetKind = nd.targetKind === 'dm' ? 'dm' : 'room';
  const targetName = typeof nd.targetName === 'string' ? nd.targetName.trim().slice(0, 80) : '';
  const defaultLabel = targetName
    ? (targetKind === 'room' ? `Open #${targetName}` : `Open ${targetName} DM`)
    : 'Open Next Room';
  return {
    targetChannelId,
    targetName,
    targetKind,
    targetAgentId: typeof nd.targetAgentId === 'string' ? nd.targetAgentId : null,
    targetMembers: Array.isArray(nd.targetMembers) ? nd.targetMembers.filter((m) => typeof m === 'string') : [],
    label: (typeof nd.label === 'string' ? nd.label.trim().slice(0, 120) : '') || defaultLabel,
    subtitle: typeof nd.subtitle === 'string' ? nd.subtitle.trim().slice(0, 180) : '',
    setBy: typeof nd.setBy === 'string' && nd.setBy.trim() ? nd.setBy.trim() : 'chair',
    at: nd.at || new Date().toISOString(),
  };
}

const PREVIEW_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function cleanPreviewString(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function oneLinePreview(value, max) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

export const MAX_PREFLIGHT_PINS = 10;
export const MAX_LIVING_MARKS = 30;
const PIN_STATUSES = new Set(['open', 'answered']);
const LIVING_STATUSES = new Set(['working', 'resolved', 'open']);
const ATTACHMENT_URL_RE = /^\/api\/attachments\/c-[a-z0-9-]+\/a-[a-z0-9]+-[a-f0-9]{8}\.(png|jpg|webp|gif)$/;

function contenderOf(value) {
  const v = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return v === 'A' || v === 'B' ? v : null;
}

function cleanRect(r) {
  if (!r || typeof r !== 'object') return null;
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
  const left = n(r.left ?? r.x);
  const top = n(r.top ?? r.y);
  if (left === null || top === null) return null;
  return { left, top, width: Math.max(0, n(r.width ?? r.w) || 0), height: Math.max(0, n(r.height ?? r.h) || 0) };
}

function cleanAttachmentUrl(value) {
  const s = cleanPreviewString(value, 512);
  return ATTACHMENT_URL_RE.test(s) ? s : null;
}

function cleanIso(value) {
  return typeof value === 'string' && value && !Number.isNaN(Date.parse(value)) ? value : null;
}

function normalizeContenderB(c) {
  if (!c || typeof c !== 'object') return null;
  const id = typeof c.id === 'string' && PREVIEW_ID_RE.test(c.id) ? c.id : null;
  const url = cleanPreviewString(c.url, 2048);
  const proxyUrl = cleanPreviewString(c.proxyUrl, 2048);
  if (!id || !url || !proxyUrl) return null;
  return { id, title: cleanPreviewString(c.title, 160) || 'Take B', url, proxyUrl };
}

/** One `M1 · M2 · M3` pre-flight pin (an agent's question pinned onto the preview before you look). */
export function normalizePreflightPin(p, index = 0) {
  if (!p || typeof p !== 'object') return null;
  const note = cleanPreviewString(p.note, 600);
  if (!note) return null;
  const labelRaw = oneLinePreview(p.label, 16);
  const scrollY = typeof p.scrollY === 'number' && Number.isFinite(p.scrollY) ? Math.round(p.scrollY) : null;
  const status = PIN_STATUSES.has(p.status) ? p.status : 'open';
  return {
    id: typeof p.id === 'string' && /^pin-[a-z0-9-]{1,40}$/.test(p.id) ? p.id : `pin-${crypto.randomBytes(4).toString('hex')}`,
    label: labelRaw || `M${index + 1}`,
    selector: oneLinePreview(p.selector, 400) || null,
    textExact: oneLinePreview(p.textExact, 300) || null,
    note,
    pageUrl: cleanPreviewString(p.pageUrl, 2048) || null,
    scrollY,
    rect: cleanRect(p.rect),
    contender: contenderOf(p.contender),
    by: oneLinePreview(p.by, 40) || 'chair',
    at: cleanIso(p.at) || new Date().toISOString(),
    status,
    reply: status === 'answered' ? (cleanPreviewString(p.reply, 600) || null) : null,
    answeredAt: status === 'answered' ? cleanIso(p.answeredAt) : null,
  };
}

/** One living mark: a submitted `#n` that pulses amber while agents work, then flips to an emerald ✓. */
export function normalizeLivingMark(m) {
  if (!m || typeof m !== 'object') return null;
  const num = Number(m.num ?? m.n);
  if (!Number.isInteger(num) || num < 1 || num > 999) return null;
  const status = LIVING_STATUSES.has(m.status) ? m.status : 'open';
  return {
    num,
    id: oneLinePreview(m.id, 64) || `m${num}`,
    kind: oneLinePreview(m.kind, 16) || 'draw',
    intent: oneLinePreview(m.intent, 16) || 'note',
    contender: contenderOf(m.contender),
    label: oneLinePreview(m.label, 200) || null,
    note: oneLinePreview(m.note, 240) || null,
    status,
    reply: cleanPreviewString(m.reply, 400) || null,
    resolvedBy: oneLinePreview(m.resolvedBy, 40) || null,
    resolvedAt: cleanIso(m.resolvedAt),
  };
}

/**
 * Channel `activePreview`: the live web target (or room image) currently staged for Preview Studio.
 * URLs are validated by the HTTP layer before they reach the store; this only enforces shape.
 * Stage B adds A|B contenders, pre-flight pins, living marks, revision/reload state, and Before snapshots.
 */
function normalizeActivePreview(p) {
  if (!p || typeof p !== 'object') return null;
  const kind = p.kind === 'image' ? 'image' : 'web';
  const id = typeof p.id === 'string' && PREVIEW_ID_RE.test(p.id) ? p.id : null;
  if (!id) return null;
  const url = cleanPreviewString(p.url, 2048) || null;
  const imageUrl = kind === 'image' ? (cleanPreviewString(p.imageUrl, 512) || null) : null;
  const proxyUrl = kind === 'web' ? (cleanPreviewString(p.proxyUrl, 2048) || null) : null;
  if (kind === 'web' && (!url || !proxyUrl)) return null;
  if (kind === 'image' && !imageUrl) return null;
  const revision = Number.isInteger(p.revision) && p.revision >= 1 ? p.revision : 1;
  const pins = (Array.isArray(p.preflightPins) ? p.preflightPins : [])
    .map((pin, i) => normalizePreflightPin(pin, i))
    .filter(Boolean)
    .slice(0, MAX_PREFLIGHT_PINS);
  const livingMarks = (Array.isArray(p.livingMarks) ? p.livingMarks : [])
    .map(normalizeLivingMark)
    .filter(Boolean)
    .slice(0, MAX_LIVING_MARKS);
  const workingAgents = Array.isArray(p.workingAgents)
    ? [...new Set(p.workingAgents.filter((a) => typeof a === 'string' && /^[a-z0-9-]{1,40}$/.test(a)))]
    : [];
  return {
    id,
    title: cleanPreviewString(p.title, 160) || (kind === 'image' ? 'Image preview' : 'Live preview'),
    url,
    proxyUrl,
    kind,
    imageUrl,
    stagedBy: cleanPreviewString(p.stagedBy, 40) || 'you',
    stagedAt: typeof p.stagedAt === 'string' && p.stagedAt ? p.stagedAt : new Date().toISOString(),
    contenderB: kind === 'web' ? normalizeContenderB(p.contenderB) : null,
    revision,
    preflightPins: pins,
    livingMarks,
    livingMarksMessageId: livingMarks.length ? (oneLinePreview(p.livingMarksMessageId, 64) || null) : null,
    livingMarksRevision: livingMarks.length && Number.isInteger(p.livingMarksRevision) ? p.livingMarksRevision : null,
    workingAgents: livingMarks.some((m) => m.status === 'working') ? workingAgents : [],
    beforeSnapshotUrl: cleanAttachmentUrl(p.beforeSnapshotUrl),
    beforeSnapshotUrlB: cleanAttachmentUrl(p.beforeSnapshotUrlB),
    annotatedSnapshotUrl: cleanAttachmentUrl(p.annotatedSnapshotUrl),
    annotatedSnapshotUrlB: cleanAttachmentUrl(p.annotatedSnapshotUrlB),
    lastReloadedAt: cleanIso(p.lastReloadedAt),
    lastReloadBy: p.lastReloadedAt ? (oneLinePreview(p.lastReloadBy, 40) || null) : null,
    lastReloadSummary: p.lastReloadedAt ? (cleanPreviewString(p.lastReloadSummary, 600) || null) : null,
    lastReloadAuto: p.lastReloadedAt ? Boolean(p.lastReloadAuto) : false,
  };
}

/** Concise 1-line excerpt of an agent reply for a resolved living mark (markdown stripped, ≤ 140 chars). */
export function replyExcerpt(text, max = 140) {
  const lines = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[#>*\-+]+|\d+[.)])\s*/, '').replace(/[*_`~]+/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const first = lines[0] || '';
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
}

function normalizeSeatModelSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const model = typeof spec.model === 'string' && spec.model.trim() ? spec.model.trim() : null;
  if (!model) return null;
  const effort = typeof spec.effort === 'string' && spec.effort.trim() ? spec.effort.trim() : null;
  // Floor rooms always run on flat plans, never metered API credits.
  return { model, effort, useApi: false };
}

function normalizeSeatModels(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [agentId, spec] of Object.entries(raw)) {
    const clean = normalizeSeatModelSpec(spec);
    if (clean) out[agentId] = clean;
  }
  return out;
}

function normalizeThinkingBySeat(raw, legacyThinking) {
  const out = {};
  if (raw && typeof raw === 'object') {
    for (const [agentId, t] of Object.entries(raw)) {
      if (t && typeof t === 'object') out[agentId] = { ...t, who: agentId };
    }
  }
  if (!Object.keys(out).length && legacyThinking && typeof legacyThinking === 'object' && legacyThinking.who) {
    out[legacyThinking.who] = legacyThinking;
  }
  return out;
}

function normalizeChannel(ch) {
  if (!ch || typeof ch !== 'object') return ch;
  const members = Array.isArray(ch.members)
    ? ch.members
    : (ch.agentId ? [ch.agentId] : []);
  const seats = {};
  for (const memberId of members) {
    const prev = (ch.seats && ch.seats[memberId]) || {};
    seats[memberId] = {
      sessionId: prev.sessionId ?? null,
      seen: Number(prev.seen) || 0,
      turns: Number(prev.turns) || 0,
      saved: Boolean(prev.saved),
    };
  }
  for (const [k, v] of Object.entries(ch.seats || {})) {
    if (!seats[k]) {
      seats[k] = {
        sessionId: v?.sessionId ?? null,
        seen: Number(v?.seen) || 0,
        turns: Number(v?.turns) || 0,
        saved: Boolean(v?.saved),
      };
    }
  }
  const rawStrip = ch.strip && typeof ch.strip === 'object' ? ch.strip : {};
  const thinkingBySeat = normalizeThinkingBySeat(ch.thinkingBySeat, ch.thinking);
  const activeAgents = Object.keys(thinkingBySeat);
  const thinking = ch.thinking && activeAgents.includes(ch.thinking.who)
    ? ch.thinking
    : (activeAgents.length ? thinkingBySeat[activeAgents[activeAgents.length - 1]] : null);
  return {
    ...ch,
    members,
    seats,
    strip: {
      landed: normalizeStripList(rawStrip.landed),
      tries: normalizeStripList(rawStrip.tries),
      parked: normalizeStripList(rawStrip.parked),
    },
    stripUpdatedBy: typeof ch.stripUpdatedBy === 'string' ? ch.stripUpdatedBy : null,
    stripUpdatedAt: ch.stripUpdatedAt ?? null,
    nextDoor: normalizeNextDoor(ch.nextDoor),
    activePreview: normalizeActivePreview(ch.activePreview),
    closedAt: ch.closedAt ?? null,
    closing: Boolean(ch.closing),
    seatModels: normalizeSeatModels(ch.seatModels),
    thinking: thinking || null,
    thinkingBySeat,
    activeAgents,
    activeAgent: thinking?.who || null,
    messages: Array.isArray(ch.messages) ? ch.messages : [],
  };
}

function summarizeChannel(rawCh) {
  const ch = normalizeChannel(rawCh);
  const last = ch.messages[ch.messages.length - 1] || null;
  const rawPreview = last ? String(last.text || '').replace(/\s+/g, ' ').trim() : '';
  const lastMessagePreview = rawPreview.length > 90 ? `${rawPreview.slice(0, 89)}…` : rawPreview;
  return {
    id: ch.id,
    kind: ch.kind,
    name: ch.name,
    agentId: ch.agentId,
    members: ch.members,
    archived: !!ch.archived,
    created: ch.created,
    updated: ch.updated,
    closedAt: ch.closedAt,
    closing: ch.closing,
    messageCount: ch.messages.length,
    lastMessagePreview,
    lastMessageWho: last ? last.who : null,
    lastMessageAt: last ? last.at : null,
    thinking: ch.thinking || null,
    activeAgents: ch.activeAgents,
    stripCounts: {
      landed: ch.strip.landed.length,
      tries: ch.strip.tries.length,
      parked: ch.strip.parked.length,
    },
    hasNextDoor: Boolean(ch.nextDoor),
    activePreview: ch.activePreview,
    savedSeats: Object.entries(ch.seats || {})
      .filter(([, s]) => s.saved)
      .map(([k]) => k),
  };
}

export function createStore(stateDir, { agents = AGENTS } = {}) {
  const channelsDir = path.join(stateDir, 'channels');
  const modelDefaultsFile = path.join(stateDir, 'model-defaults.json');
  fs.mkdirSync(channelsDir, { recursive: true });

  function channelFile(id) {
    if (!ID_RE.test(String(id || ''))) return null;
    return path.join(channelsDir, `${id}.json`);
  }

  function promptLogFile(id) {
    if (!ID_RE.test(String(id || ''))) return null;
    return path.join(channelsDir, `${id}.prompts.jsonl`);
  }

  function readChannelRaw(id) {
    const file = channelFile(id);
    if (!file || !fs.existsSync(file)) return null;
    return normalizeChannel(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  function saveChannel(ch) {
    const file = channelFile(ch.id);
    if (!file) throw new Error(`Invalid channel id: ${ch.id}`);
    atomicWriteJson(file, ch);
    return ch;
  }

  function createChannel({ kind = 'dm', agentId, name, members } = {}) {
    const resolvedKind = kind === 'room' ? 'room' : 'dm';
    const now = new Date();
    const iso = now.toISOString();

    let resolvedMembers = [];
    let resolvedAgentId = null;
    let resolvedName = typeof name === 'string' ? name.trim() : '';

    if (resolvedKind === 'dm') {
      resolvedAgentId = agentId || null;
      const agent = agents[resolvedAgentId];
      if (!agent || agent.disabled) {
        throw new Error(`Unknown or unavailable agent: ${resolvedAgentId}`);
      }
      resolvedMembers = [resolvedAgentId];
      if (!resolvedName) resolvedName = agent.name;
    } else {
      const seen = new Set();
      for (const memberId of Array.isArray(members) ? members : []) {
        if (agents[memberId] && !agents[memberId].disabled && !seen.has(memberId)) {
          seen.add(memberId);
          resolvedMembers.push(memberId);
        }
      }
      if (!resolvedMembers.length) {
        throw new Error('Room requires at least one enabled agent');
      }
      if (!resolvedName) resolvedName = 'Room';
    }

    let id = makeChannelId(now);
    while (fs.existsSync(channelFile(id))) {
      id = makeChannelId(now);
    }

    const seats = {};
    for (const memberId of resolvedMembers) {
      seats[memberId] = { sessionId: null, seen: 0, turns: 0, saved: false };
    }

    const channel = {
      id,
      kind: resolvedKind,
      name: resolvedName,
      agentId: resolvedAgentId,
      members: resolvedMembers,
      archived: false,
      closedAt: null,
      closing: false,
      created: iso,
      updated: iso,
      seats,
      strip: { landed: [], tries: [], parked: [] },
      stripUpdatedBy: null,
      stripUpdatedAt: null,
      nextDoor: null,
      activePreview: null,
      seatModels: {},
      thinking: null,
      thinkingBySeat: {},
      messages: [],
    };

    return saveChannel(normalizeChannel(channel));
  }

  function ensureSeedChannels() {
    const files = fs.readdirSync(channelsDir).filter((f) => f.endsWith('.json'));
    if (files.length > 0) return false;
    const enabled = Object.keys(agents).filter((id) => agents[id] && !agents[id].disabled);
    for (const id of enabled) {
      createChannel({ kind: 'dm', agentId: id, name: agents[id].name });
    }
    return true;
  }

  function listChannels() {
    const files = fs.readdirSync(channelsDir).filter((f) => /^c-.*\.json$/.test(f));
    const list = [];
    for (const file of files) {
      try {
        const ch = JSON.parse(fs.readFileSync(path.join(channelsDir, file), 'utf8'));
        list.push(summarizeChannel(ch));
      } catch {
        // Ignore corrupt/partial files outside atomic rename.
      }
    }
    list.sort((a, b) => Date.parse(b.updated || 0) - Date.parse(a.updated || 0));
    return list;
  }

  function getChannel(id) {
    return readChannelRaw(id);
  }

  function updateChannel(id, patch = {}) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    if (typeof patch.name === 'string' && patch.name.trim()) {
      ch.name = patch.name.trim();
    }
    if (typeof patch.archived === 'boolean') {
      ch.archived = patch.archived;
    }
    if (patch.strip && typeof patch.strip === 'object') {
      ch.strip = {
        landed: Array.isArray(patch.strip.landed) ? normalizeStripList(patch.strip.landed) : ch.strip.landed,
        tries: Array.isArray(patch.strip.tries) ? normalizeStripList(patch.strip.tries) : ch.strip.tries,
        parked: Array.isArray(patch.strip.parked) ? normalizeStripList(patch.strip.parked) : ch.strip.parked,
      };
      ch.stripUpdatedBy = typeof patch.by === 'string' && patch.by.trim() ? patch.by.trim() : 'you';
      ch.stripUpdatedAt = new Date().toISOString();
    }
    if (patch.nextDoor === null) {
      ch.nextDoor = null;
    }
    ch.updated = new Date().toISOString();
    saveChannel(ch);
    return ch;
  }

  function findStripItem(ch, { itemId, match, buckets }) {
    const cleanId = typeof itemId === 'string' ? itemId.trim() : '';
    const cleanMatch = typeof match === 'string' ? match.trim().toLowerCase() : '';
    for (const b of buckets) {
      const arr = ch.strip[b] || [];
      if (cleanId) {
        const idx = arr.findIndex((it) => it.id === cleanId);
        if (idx >= 0) return { bucket: b, index: idx, item: arr[idx] };
      }
    }
    if (cleanMatch) {
      for (const b of buckets) {
        const arr = ch.strip[b] || [];
        const idx = arr.findIndex((it) => it.text.trim().toLowerCase() === cleanMatch);
        if (idx >= 0) return { bucket: b, index: idx, item: arr[idx] };
      }
      for (const b of buckets) {
        const arr = ch.strip[b] || [];
        const idx = arr.findIndex((it) => it.text.trim().toLowerCase().includes(cleanMatch));
        if (idx >= 0) return { bucket: b, index: idx, item: arr[idx] };
      }
    }
    return null;
  }

  function applySingleStripOp(ch, op, defaultBy, nowIso, { soft = false } = {}) {
    const action = op?.action;
    const by = (typeof op?.by === 'string' && op.by.trim()) ? op.by.trim() : defaultBy;
    const bucket = op?.bucket;
    const toBucket = op?.toBucket || op?.to;
    const itemId = op?.itemId || op?.id;
    const match = op?.match;

    const fail = (msg, status = 400) => {
      if (soft) return false;
      throw Object.assign(new Error(msg), { status });
    };

    if (action === 'add') {
      if (!VALID_BUCKETS.has(bucket)) return fail('Invalid strip bucket', 400);
      const clean = typeof op?.text === 'string' ? op.text.trim().slice(0, 240) : '';
      if (!clean) return fail('Strip item text is required', 400);
      const exists = ch.strip[bucket].some((it) => it.text.trim().toLowerCase() === clean.toLowerCase());
      if (exists) return false;
      ch.strip[bucket].push(makeStripItem(clean, by, nowIso));
      return true;
    }

    if (action === 'remove') {
      if (!itemId && !match) return fail('itemId or match is required', 400);
      const targetBuckets = bucket && VALID_BUCKETS.has(bucket) ? [bucket] : [...VALID_BUCKETS];
      const found = findStripItem(ch, { itemId, match, buckets: targetBuckets });
      if (!found) return false;
      ch.strip[found.bucket].splice(found.index, 1);
      return true;
    }

    if (action === 'promote') {
      if (!itemId && !match) return fail('itemId or match is required', 400);
      const sourceBuckets = bucket && VALID_BUCKETS.has(bucket) && bucket !== 'landed'
        ? [bucket]
        : ['tries', 'parked'];
      const found = findStripItem(ch, { itemId, match, buckets: sourceBuckets });
      if (!found) return fail('Strip item not found to promote', 404);
      const [moved] = ch.strip[found.bucket].splice(found.index, 1);
      const updatedText = typeof op?.text === 'string' && op.text.trim() ? op.text.trim().slice(0, 240) : moved.text;
      ch.strip.landed.push({ ...moved, text: updatedText, by, at: nowIso });
      return true;
    }

    if (action === 'move') {
      if (!itemId && !match) return fail('itemId or match is required', 400);
      if (!VALID_BUCKETS.has(toBucket)) return fail('Valid toBucket is required', 400);
      const sourceBuckets = bucket && VALID_BUCKETS.has(bucket) ? [bucket] : [...VALID_BUCKETS];
      const found = findStripItem(ch, { itemId, match, buckets: sourceBuckets });
      if (!found) return fail('Strip item not found to move', 404);
      if (found.bucket === toBucket) {
        if (typeof op?.text === 'string' && op.text.trim()) {
          ch.strip[found.bucket][found.index] = {
            ...found.item,
            text: op.text.trim().slice(0, 240),
            by,
            at: nowIso,
          };
          return true;
        }
        return false;
      }
      const [moved] = ch.strip[found.bucket].splice(found.index, 1);
      const updatedText = typeof op?.text === 'string' && op.text.trim() ? op.text.trim().slice(0, 240) : moved.text;
      ch.strip[toBucket].push({ ...moved, text: updatedText, by, at: nowIso });
      return true;
    }

    if (action === 'update') {
      if (!itemId && !match) return fail('itemId or match is required', 400);
      const sourceBuckets = bucket && VALID_BUCKETS.has(bucket) ? [bucket] : [...VALID_BUCKETS];
      const found = findStripItem(ch, { itemId, match, buckets: sourceBuckets });
      if (!found) return fail('Strip item not found to update', 404);
      const nextText = typeof op?.text === 'string' && op.text.trim()
        ? op.text.trim().slice(0, 240)
        : found.item.text;
      const destBucket = toBucket && VALID_BUCKETS.has(toBucket) ? toBucket : found.bucket;
      if (destBucket === found.bucket) {
        ch.strip[found.bucket][found.index] = { ...found.item, text: nextText, by, at: nowIso };
      } else {
        const [moved] = ch.strip[found.bucket].splice(found.index, 1);
        ch.strip[destBucket].push({ ...moved, text: nextText, by, at: nowIso });
      }
      return true;
    }

    if (action === 'replace') {
      let changed = false;
      for (const b of VALID_BUCKETS) {
        if (Array.isArray(op?.[b])) {
          ch.strip[b] = normalizeStripList(
            op[b].map((entry) => (typeof entry === 'string' ? { text: entry, by, at: nowIso } : { ...entry, by: entry?.by || by, at: entry?.at || nowIso }))
          );
          changed = true;
        }
      }
      if (!changed) return fail('At least one strip bucket array is required for replace', 400);
      return true;
    }

    return fail('Invalid strip action', 400);
  }

  function mutateStrip(id, payload = {}, { soft = false } = {}) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    const nowIso = new Date().toISOString();
    const defaultBy = typeof payload.by === 'string' && payload.by.trim() ? payload.by.trim() : 'you';

    if (payload.action === 'batch') {
      if (!Array.isArray(payload.ops) || !payload.ops.length) {
        if (soft) return ch;
        throw Object.assign(new Error('ops array is required for batch'), { status: 400 });
      }
      let anyChanged = false;
      for (const op of payload.ops) {
        if (applySingleStripOp(ch, op, defaultBy, nowIso, { soft })) {
          anyChanged = true;
        }
      }
      if (anyChanged) {
        ch.stripUpdatedBy = defaultBy;
        ch.stripUpdatedAt = nowIso;
        ch.updated = nowIso;
        saveChannel(ch);
      }
      return ch;
    }

    const changed = applySingleStripOp(ch, payload, defaultBy, nowIso, { soft });
    if (changed || !soft) {
      ch.stripUpdatedBy = defaultBy;
      ch.stripUpdatedAt = nowIso;
      ch.updated = nowIso;
      saveChannel(ch);
    }
    return ch;
  }

  function resolveChannelTarget({ targetChannelId, targetName } = {}) {
    if (typeof targetChannelId === 'string' && ID_RE.test(targetChannelId.trim())) {
      return readChannelRaw(targetChannelId.trim());
    }
    const cleanName = typeof targetName === 'string' ? targetName.replace(/^#+/, '').trim().toLowerCase() : '';
    if (!cleanName) return null;
    const all = listChannels();
    const activeMatch = all.find((c) => !c.archived && c.name.trim().toLowerCase() === cleanName);
    if (activeMatch) return readChannelRaw(activeMatch.id);
    const anyMatch = all.find((c) => c.name.trim().toLowerCase() === cleanName);
    return anyMatch ? readChannelRaw(anyMatch.id) : null;
  }

  function setNextDoor(id, { targetChannelId, channelId, targetName, channelName, label, subtitle, setBy = 'chair' } = {}) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    const target = resolveChannelTarget({
      targetChannelId: targetChannelId || channelId,
      targetName: targetName || channelName,
    });
    if (!target) {
      throw Object.assign(new Error('Target channel not found for Next Door'), { status: 404 });
    }
    if (target.id === ch.id) {
      throw Object.assign(new Error('Next Door cannot point to the same room'), { status: 400 });
    }
    const nowIso = new Date().toISOString();
    ch.nextDoor = normalizeNextDoor({
      targetChannelId: target.id,
      targetName: target.name,
      targetKind: target.kind,
      targetAgentId: target.agentId || null,
      targetMembers: target.members || [],
      label,
      subtitle,
      setBy,
      at: nowIso,
    });
    ch.updated = nowIso;
    saveChannel(ch);
    return ch;
  }

  function clearNextDoor(id) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    ch.nextDoor = null;
    ch.updated = new Date().toISOString();
    saveChannel(ch);
    return ch;
  }

  /** Stage (replace) the channel's Preview Studio target. Returns the updated channel or null. */
  function setChannelPreview(id, preview) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    const clean = normalizeActivePreview(preview);
    if (!clean) throw Object.assign(new Error('Invalid preview'), { status: 400 });
    ch.activePreview = clean;
    ch.updated = new Date().toISOString();
    saveChannel(ch);
    return ch;
  }

  function clearChannelPreview(id) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    ch.activePreview = null;
    ch.updated = new Date().toISOString();
    saveChannel(ch);
    return ch;
  }

  /**
   * Read-modify-write on `channel.activePreview`. `fn(preview, nowIso)` mutates a copy and may return a value.
   * Returns `{ channel, preview, result }`; null if the channel is missing; 409 if nothing is staged.
   */
  function mutatePreview(id, fn, { soft = false } = {}) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    if (!ch.activePreview) {
      if (soft) return { channel: ch, preview: null, result: null };
      throw Object.assign(new Error('No preview is staged in this channel'), { status: 409 });
    }
    const nowIso = new Date().toISOString();
    const draft = JSON.parse(JSON.stringify(ch.activePreview));
    const result = fn(draft, nowIso);
    if (result === false) return { channel: ch, preview: ch.activePreview, result: null };
    ch.activePreview = normalizeActivePreview(draft) || ch.activePreview;
    ch.updated = nowIso;
    saveChannel(ch);
    return { channel: ch, preview: ch.activePreview, result };
  }

  /** Add (or `replace`) `M1 · M2 · M3` pre-flight pins. Validates every pin before writing any. */
  function addPreviewPins(id, rawPins, { replace = false, by = 'chair' } = {}) {
    if (!Array.isArray(rawPins) || !rawPins.length) {
      throw Object.assign(new Error('pins must be a non-empty array'), { status: 400 });
    }
    return mutatePreview(id, (p, nowIso) => {
      const kept = replace ? [] : p.preflightPins;
      if (kept.length + rawPins.length > MAX_PREFLIGHT_PINS) {
        throw Object.assign(new Error(`At most ${MAX_PREFLIGHT_PINS} pre-flight pins per preview`), { status: 400 });
      }
      let next = kept.reduce((max, pin) => {
        const m = String(pin.label || '').match(/^M(\d+)$/i);
        return m ? Math.max(max, Number(m[1])) : max;
      }, 0) + 1;
      const added = rawPins.map((raw, i) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw Object.assign(new Error(`Pin #${i + 1} must be an object`), { status: 400 });
        }
        const explicit = oneLinePreview(raw.label, 16);
        const pin = normalizePreflightPin({
          ...raw,
          id: undefined,
          label: explicit || `M${next}`,
          by: oneLinePreview(raw.by, 40) || by,
          at: nowIso,
          status: 'open',
          reply: null,
        });
        if (!pin) throw Object.assign(new Error(`Pin #${i + 1} needs a note`), { status: 400 });
        if (!explicit) next += 1;
        return pin;
      });
      p.preflightPins = [...kept, ...added];
      return added;
    });
  }

  /** Remove one pin (`pinId`) or clear them all. 404 for an unknown pin id. */
  function removePreviewPins(id, { pinId = null } = {}) {
    return mutatePreview(id, (p) => {
      if (pinId) {
        const before = p.preflightPins.length;
        p.preflightPins = p.preflightPins.filter((pin) => pin.id !== pinId && pin.label !== pinId);
        if (p.preflightPins.length === before) throw Object.assign(new Error(`Pin ${pinId} not found`), { status: 404 });
        return before - p.preflightPins.length;
      }
      const removed = p.preflightPins.length;
      p.preflightPins = [];
      return removed;
    });
  }

  /** Mark pins `answered` from human `pinReplies: [{ id?, label?, reply }]`; returns the matched pins. */
  function answerPreviewPins(id, replies = []) {
    const out = mutatePreview(id, (p, nowIso) => {
      const answered = [];
      for (const r of replies) {
        const reply = cleanPreviewString(r?.reply, 600);
        if (!reply) continue;
        const label = oneLinePreview(r?.label, 16).toLowerCase();
        const pin = p.preflightPins.find((x) => (r?.id && x.id === r.id) || (label && x.label.toLowerCase() === label));
        if (!pin) continue;
        pin.status = 'answered';
        pin.reply = reply;
        pin.answeredAt = nowIso;
        answered.push({ id: pin.id, label: pin.label, note: pin.note, reply });
      }
      return answered.length ? answered : false;
    }, { soft: true });
    return out ? { ...out, result: out.result || [] } : null;
  }

  /** A markup drop just woke `agents`: its marks become living marks pulsing `working`. */
  function startLivingMarks(id, { marks = [], agents: workingAgents = [], messageId = null } = {}) {
    return mutatePreview(id, (p) => {
      p.livingMarks = marks.slice(0, MAX_LIVING_MARKS).map((m) => ({ ...m, status: 'working', reply: null, resolvedBy: null, resolvedAt: null }));
      p.workingAgents = [...workingAgents];
      p.livingMarksMessageId = messageId;
      p.livingMarksRevision = p.revision;
      return p.livingMarks.length;
    }, { soft: true });
  }

  function resolveMarks(p, { nums = null, replies = new Map(), by, nowIso, fallbackReply = null }) {
    const resolved = [];
    for (const m of p.livingMarks) {
      const targeted = nums ? nums.has(m.num) : m.status === 'working';
      if (!targeted) continue;
      m.status = 'resolved';
      m.reply = replies.get(m.num) || fallbackReply || m.reply || null;
      m.resolvedBy = by;
      m.resolvedAt = nowIso;
      resolved.push(m.num);
    }
    if (!p.livingMarks.some((m) => m.status === 'working')) p.workingAgents = [];
    return resolved;
  }

  /**
   * Living reload: bump `revision`, stamp `lastReloadedAt`, and flip living marks to `resolved`
   * (the listed `resolvedMarks`, or every `working` mark when none are listed).
   */
  function reloadPreview(id, { summary = '', resolvedMarks = null, by = 'chair', auto = false } = {}) {
    return mutatePreview(id, (p, nowIso) => {
      const cleanSummary = cleanPreviewString(summary, 600);
      const replies = new Map();
      let nums = null;
      if (Array.isArray(resolvedMarks) && resolvedMarks.length) {
        nums = new Set();
        for (const r of resolvedMarks) {
          const n = Number(typeof r === 'object' && r ? (r.num ?? r.n) : r);
          if (!Number.isInteger(n)) continue;
          nums.add(n);
          const reply = typeof r === 'object' && r ? cleanPreviewString(r.reply, 400) : '';
          if (reply) replies.set(n, reply);
        }
      }
      const resolved = resolveMarks(p, { nums, replies, by, nowIso, fallbackReply: replyExcerpt(cleanSummary) || null });
      p.revision += 1;
      p.lastReloadedAt = nowIso;
      p.lastReloadBy = by;
      p.lastReloadSummary = cleanSummary || null;
      p.lastReloadAuto = Boolean(auto);
      return { revision: p.revision, resolved, auto: Boolean(auto) };
    });
  }

  /**
   * One woken turn of a markup drop finished. If its marks are still `working` and nobody explicitly
   * reloaded since the drop, auto-reload with a 1-line excerpt of the reply. Otherwise just retire the
   * seat; once no woken seat is left, any still-working marks fall back to `open` (no endless pulse).
   * Returns `{ action: 'reloaded'|'waiting'|'idle'|'none', … }` or null when the drop is stale.
   */
  function finishLivingTurn(id, { agentId, messageId, ok = false, replyText = '' } = {}) {
    const out = mutatePreview(id, (p, nowIso) => {
      if (!messageId || p.livingMarksMessageId !== messageId) return false;
      const remaining = p.workingAgents.filter((a) => a !== agentId);
      const working = p.livingMarks.filter((m) => m.status === 'working');
      if (!working.length) {
        if (remaining.length === p.workingAgents.length) return false;
        p.workingAgents = remaining;
        return { action: 'none' };
      }
      const explicitSinceDrop = p.revision > (p.livingMarksRevision || 1) && !p.lastReloadAuto;
      if (ok && !explicitSinceDrop) {
        const excerpt = replyExcerpt(replyText) || 'Done';
        const resolved = resolveMarks(p, { by: agentId, nowIso, fallbackReply: excerpt });
        p.revision += 1;
        p.lastReloadedAt = nowIso;
        p.lastReloadBy = agentId;
        p.lastReloadSummary = excerpt;
        p.lastReloadAuto = true;
        p.workingAgents = [];
        return { action: 'reloaded', revision: p.revision, resolved, summary: excerpt };
      }
      p.workingAgents = remaining;
      if (remaining.length) return { action: 'waiting' };
      for (const m of working) m.status = 'open';
      return { action: 'idle', reopened: working.map((m) => m.num) };
    }, { soft: true });
    return out && out.result ? out : null;
  }

  /** Dismiss one living mark (`markId`), all with a given `status` (`resolved` / `open`), or all non-working marks. */
  function clearLivingMarks(id, { markId = null, status = null } = {}) {
    return mutatePreview(id, (p) => {
      const before = p.livingMarks.length;
      if (markId) {
        p.livingMarks = p.livingMarks.filter((m) => m.id !== markId);
      } else if (status === 'resolved' || status === 'open') {
        p.livingMarks = p.livingMarks.filter((m) => m.status !== status);
      } else {
        p.livingMarks = p.livingMarks.filter((m) => m.status === 'working');
      }
      if (!p.livingMarks.some((m) => m.status === 'working')) p.workingAgents = [];
      return before - p.livingMarks.length;
    }, { soft: true });
  }

  /** Patch Before / annotated snapshot URLs (`beforeSnapshotUrl`, `beforeSnapshotUrlB`, …). */
  function setPreviewSnapshots(id, patch = {}) {
    return mutatePreview(id, (p) => {
      for (const key of ['beforeSnapshotUrl', 'beforeSnapshotUrlB', 'annotatedSnapshotUrl', 'annotatedSnapshotUrlB']) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) p[key] = patch[key];
      }
      return true;
    }, { soft: true });
  }

  /** Every channel's staged preview (used to re-seed the proxy registry after a restart). */
  function listActivePreviews() {
    const out = [];
    for (const summary of listChannels()) {
      if (summary.activePreview) {
        out.push({ channelId: summary.id, channelName: summary.name, preview: summary.activePreview });
      }
    }
    return out;
  }

  function appendMessage(id, msg) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    const nextN = ch.messages.length + 1;
    const at = msg.at || new Date().toISOString();
    const message = {
      id: msg.id || `m-${nextN}-${crypto.randomBytes(3).toString('hex')}`,
      n: nextN,
      who: msg.who,
      text: String(msg.text || ''),
      at,
      ...(typeof msg.ms === 'number' ? { ms: msg.ms } : {}),
      ...(Array.isArray(msg.did) && msg.did.length ? { did: msg.did } : {}),
      ...(Array.isArray(msg.chairOps) && msg.chairOps.length ? { chairOps: msg.chairOps } : {}),
      ...(msg.error ? { error: true } : {}),
      ...(msg.quote && typeof msg.quote === 'object' ? { quote: msg.quote } : {}),
      ...(Array.isArray(msg.attachments) && msg.attachments.length ? { attachments: msg.attachments } : {}),
      ...(msg.meta && typeof msg.meta === 'object' ? { meta: msg.meta } : {}),
      ...(msg.preview && typeof msg.preview === 'object' ? { preview: msg.preview } : {}),
      ...(msg.markup && typeof msg.markup === 'object' ? { markup: msg.markup } : {}),
    };
    ch.messages.push(message);
    ch.updated = at;
    saveChannel(ch);
    return { channel: ch, message };
  }

  function setThinking(id, thinking) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    ch.thinking = thinking || null;
    ch.thinkingBySeat = thinking && thinking.who ? { [thinking.who]: thinking } : {};
    return saveChannel(normalizeChannel(ch));
  }

  /** Per-seat running state so parallel swings can show several thinkers at once. */
  function setSeatThinking(id, agentId, thinking) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    const bySeat = { ...ch.thinkingBySeat };
    if (thinking) {
      bySeat[agentId] = { ...thinking, who: agentId };
      ch.thinking = bySeat[agentId];
    } else {
      delete bySeat[agentId];
      if (ch.thinking?.who === agentId) ch.thinking = null;
    }
    ch.thinkingBySeat = bySeat;
    return saveChannel(normalizeChannel(ch));
  }

  function clearThinking(id) {
    return setThinking(id, null);
  }

  function readModelDefaults() {
    const raw = readJsonFile(modelDefaultsFile, {});
    return normalizeSeatModels(raw && typeof raw === 'object' ? raw : {});
  }

  function getModelDefaults() {
    return readModelDefaults();
  }

  /** Save (or clear with `null`) the global default seat model for one agent. Spec must be pre-validated. */
  function setModelDefault(agentId, spec) {
    const all = readModelDefaults();
    const clean = normalizeSeatModelSpec(spec);
    if (clean) all[agentId] = clean;
    else delete all[agentId];
    atomicWriteJson(modelDefaultsFile, all);
    return all;
  }

  /** Per-channel seat override (`channel.seatModels[agentId]`); `null` clears back to defaults. */
  function setChannelModel(id, agentId, spec) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    const next = { ...ch.seatModels };
    const clean = normalizeSeatModelSpec(spec);
    if (clean) next[agentId] = clean;
    else delete next[agentId];
    ch.seatModels = next;
    ch.updated = new Date().toISOString();
    return saveChannel(normalizeChannel(ch));
  }

  /** Effective seat spec: channel override, then saved global default, then config.mjs. */
  function getEffectiveModel(channel, agentId) {
    const ch = typeof channel === 'string' ? readChannelRaw(channel) : channel;
    const agent = agents[agentId];
    const engine = agent?.engine === 'agy' ? 'agy' : 'claude';
    const seat = normalizeSeatModelSpec(ch?.seatModels?.[agentId]);
    if (seat) return { ...seat, engine, source: 'channel' };
    const saved = readModelDefaults()[agentId];
    if (saved) return { ...saved, engine, source: 'default' };
    return { ...configDefaultSpec(agent), engine, source: 'config' };
  }

  function setClosing(id, closing) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    ch.closing = Boolean(closing);
    saveChannel(ch);
    return ch;
  }

  function setClosed(id, closedAt, { archive = true } = {}) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    ch.closing = false;
    ch.closedAt = closedAt || new Date().toISOString();
    if (archive) ch.archived = true;
    ch.updated = ch.closedAt;
    saveChannel(ch);
    return ch;
  }

  function updateSeat(id, agentId, patch) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    if (!ch.seats) ch.seats = {};
    const prev = ch.seats[agentId] || { sessionId: null, seen: 0, turns: 0, saved: false };
    ch.seats[agentId] = { ...prev, ...patch };
    saveChannel(ch);
    return ch;
  }

  function logPrompt(id, entry) {
    const file = promptLogFile(id);
    if (!file) return;
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  function clearStaleRunningStates() {
    const files = fs.readdirSync(channelsDir).filter((f) => /^c-.*\.json$/.test(f));
    let cleared = 0;
    for (const file of files) {
      const id = file.slice(0, -5);
      const ch = readChannelRaw(id);
      if (!ch) continue;
      if (ch.thinking || ch.closing || ch.activeAgents.length) {
        ch.thinking = null;
        ch.thinkingBySeat = {};
        ch.closing = false;
        saveChannel(normalizeChannel(ch));
        cleared += 1;
      }
    }
    return cleared;
  }

  return {
    stateDir,
    channelsDir,
    ensureSeedChannels,
    clearStaleRunningStates,
    listChannels,
    getChannel,
    createChannel,
    updateChannel,
    mutateStrip,
    setNextDoor,
    clearNextDoor,
    setChannelPreview,
    clearChannelPreview,
    mutatePreview,
    addPreviewPins,
    removePreviewPins,
    answerPreviewPins,
    startLivingMarks,
    clearLivingMarks,
    reloadPreview,
    finishLivingTurn,
    setPreviewSnapshots,
    listActivePreviews,
    appendMessage,
    setThinking,
    setSeatThinking,
    clearThinking,
    getModelDefaults,
    setModelDefault,
    setChannelModel,
    getEffectiveModel,
    setClosing,
    setClosed,
    updateSeat,
    logPrompt,
  };
}
