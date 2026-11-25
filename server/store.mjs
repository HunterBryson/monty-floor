import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AGENTS, HUMAN } from './config.mjs';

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
  return {
    ...ch,
    members,
    seats,
    strip: {
      landed: normalizeStripList(rawStrip.landed),
      tries: normalizeStripList(rawStrip.tries),
      parked: normalizeStripList(rawStrip.parked),
    },
    closedAt: ch.closedAt ?? null,
    closing: Boolean(ch.closing),
    thinking: ch.thinking || null,
    messages: Array.isArray(ch.messages) ? ch.messages : [],
  };
}

function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        try { fs.unlinkSync(tmp); } catch {}
        throw err;
      }
      const until = Date.now() + 25;
      while (Date.now() < until) {}
    }
  }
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
    stripCounts: {
      landed: ch.strip.landed.length,
      tries: ch.strip.tries.length,
      parked: ch.strip.parked.length,
    },
    savedSeats: Object.entries(ch.seats || {})
      .filter(([, s]) => s.saved)
      .map(([k]) => k),
  };
}

export function createStore(stateDir, { agents = AGENTS, human = HUMAN } = {}) {
  const defaultHumanId = human?.id || 'you';
  const channelsDir = path.join(stateDir, 'channels');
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
      thinking: null,
      messages: [],
    };

    return saveChannel(channel);
  }

  function ensureSeedChannels() {
    const files = fs.readdirSync(channelsDir).filter((f) => f.endsWith('.json'));
    if (files.length > 0) return false;
    const enabledIds = Object.keys(agents).filter((id) => agents[id] && !agents[id].disabled);
    const seedOrder = [...enabledIds].reverse();
    for (const id of seedOrder) {
      if (agents[id] && !agents[id].disabled) {
        createChannel({ kind: 'dm', agentId: id, name: agents[id].name });
      }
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
    }
    ch.updated = new Date().toISOString();
    saveChannel(ch);
    return ch;
  }

  function mutateStrip(id, { action, bucket, text, itemId, by = defaultHumanId } = {}) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    const nowIso = new Date().toISOString();

    if (action === 'add') {
      if (!VALID_BUCKETS.has(bucket)) {
        throw Object.assign(new Error('Invalid strip bucket'), { status: 400 });
      }
      const clean = typeof text === 'string' ? text.trim().slice(0, 240) : '';
      if (!clean) {
        throw Object.assign(new Error('Strip item text is required'), { status: 400 });
      }
      ch.strip[bucket].push(makeStripItem(clean, by, nowIso));
    } else if (action === 'remove') {
      if (!itemId) throw Object.assign(new Error('itemId is required'), { status: 400 });
      const targetBuckets = bucket && VALID_BUCKETS.has(bucket) ? [bucket] : [...VALID_BUCKETS];
      for (const b of targetBuckets) {
        ch.strip[b] = ch.strip[b].filter((it) => it.id !== itemId);
      }
    } else if (action === 'promote') {
      if (!itemId) throw Object.assign(new Error('itemId is required'), { status: 400 });
      const sourceBuckets = bucket && VALID_BUCKETS.has(bucket) && bucket !== 'landed'
        ? [bucket]
        : ['tries', 'parked'];
      let moved = null;
      for (const b of sourceBuckets) {
        const idx = ch.strip[b].findIndex((it) => it.id === itemId);
        if (idx >= 0) {
          moved = ch.strip[b].splice(idx, 1)[0];
          break;
        }
      }
      if (!moved) {
        throw Object.assign(new Error('Strip item not found to promote'), { status: 404 });
      }
      ch.strip.landed.push({ ...moved, at: nowIso });
    } else {
      throw Object.assign(new Error('Invalid strip action'), { status: 400 });
    }

    ch.updated = nowIso;
    saveChannel(ch);
    return ch;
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
      ...(msg.error ? { error: true } : {}),
      ...(msg.quote && typeof msg.quote === 'object' ? { quote: msg.quote } : {}),
    };
    ch.messages.push(message);
    ch.updated = at;
    saveChannel(ch);
    return { channel: ch, message };
  }

  function setThinking(id, thinking) {
    const ch = readChannelRaw(id);
    if (!ch) return null;
    ch.thinking = thinking;
    saveChannel(ch);
    return ch;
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
      if (ch.thinking || ch.closing) {
        ch.thinking = null;
        ch.closing = false;
        saveChannel(ch);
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
    appendMessage,
    setThinking,
    setClosing,
    setClosed,
    updateSeat,
    logPrompt,
  };
}
