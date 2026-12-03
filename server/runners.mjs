import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { isApiEligibleClaudeModel, resolveSeatModel } from './models.mjs';

const TURN_LIMIT_MS = 20 * 60 * 1000;
const DEFAULT_MAX_BUDGET_USD = 8;

function shortText(s, max = 70) {
  const clean = String(s || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function baseParts(p) {
  return String(p || '').split(/[\\/]/).filter(Boolean).slice(-2).join('/');
}

function describeClaudeTool(block) {
  const input = block.input || {};
  switch (block.name) {
    case 'Read': return `Reading ${baseParts(input.file_path)}`;
    case 'Edit':
    case 'Write': return `Writing ${baseParts(input.file_path)}`;
    case 'Grep': return `Searching "${shortText(input.pattern, 40)}"`;
    case 'Glob': return `Finding ${shortText(input.pattern, 40)}`;
    case 'Bash':
    case 'PowerShell': return `Running ${shortText(input.description || input.command, 55)}`;
    case 'WebSearch': return `Web search: ${shortText(input.query, 45)}`;
    case 'WebFetch': return `Fetching ${shortText(input.url, 45)}`;
    case 'Agent': return `Subagent: ${shortText(input.description, 45)}`;
    default: return shortText(String(block.name || 'Tool').replace(/^mcp__[^_]+__/, '').replace(/_/g, ' '), 50);
  }
}

function describeAgyStep(su) {
  const rawName = su.tool_name || su.tool_call?.name || su.step_type || 'Working';
  const clean = String(rawName).replace(/_/g, ' ');
  return shortText(clean.charAt(0).toUpperCase() + clean.slice(1), 50);
}

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } catch {
    try { child.kill(); } catch {}
  }
}

export function parseGrokLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line) return { kind: 'ignore' };
  let j;
  try {
    j = JSON.parse(line);
  } catch {
    return { kind: 'plain', text: rawLine };
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { kind: 'ignore' };
  const sessionId = j.session_id || j.sessionId || j.conversation_id || j.thread_id || null;
  const evType = String(j.type || j.event || '').toLowerCase();
  if (evType === 'error' || j.is_error === true) {
    return { kind: 'error', error: String(j.error?.message || j.error || j.message || 'Grok error'), sessionId };
  }
  if (['delta', 'text_delta', 'content_delta', 'message_delta', 'response_delta', 'chunk'].includes(evType)) {
    const delta = j.delta?.text ?? j.delta?.content ?? (typeof j.delta === 'string' ? j.delta : null)
      ?? j.text_delta ?? j.text ?? j.content ?? j.data?.delta ?? j.data?.text ?? '';
    if (typeof delta === 'string' && delta) return { kind: 'delta', delta, sessionId };
    return { kind: 'meta', sessionId };
  }
  if (['result', 'final', 'done', 'stop', 'complete', 'completed', 'response'].includes(evType)) {
    const finalText = (typeof j.result === 'string' ? j.result : j.result?.response ?? j.result?.text ?? j.result?.content)
      ?? (typeof j.response === 'string' ? j.response : null)
      ?? (typeof j.output === 'string' ? j.output : null)
      ?? (typeof j.text === 'string' ? j.text : null)
      ?? (typeof j.content === 'string' ? j.content : null) ?? '';
    return { kind: 'result', text: String(finalText || ''), sessionId };
  }
  if (['content', 'text', 'message', 'assistant_message'].includes(evType)) {
    const text = typeof j.content === 'string' ? j.content : (typeof j.text === 'string' ? j.text : (typeof j.message === 'string' ? j.message : ''));
    if (text) return { kind: 'message', text, sessionId };
  }
  if (typeof j.text_delta === 'string' && j.text_delta) return { kind: 'delta', delta: j.text_delta, sessionId };
  if (typeof j.delta === 'string' && j.delta) return { kind: 'delta', delta: j.delta, sessionId };
  if (sessionId) return { kind: 'meta', sessionId };
  return { kind: 'ignore' };
}

export function orderCloseMembers(members, agents, framerId = null) {
  const enabled = (Array.isArray(members) ? members : []).filter((m) => agents[m] && !agents[m].disabled);
  if (framerId && enabled.includes(framerId)) {
    return [...enabled.filter((m) => m !== framerId), framerId];
  }
  return enabled;
}

const CHAIR_BLOCK_RE = /```floor-chair[ \t]*\r?\n([\s\S]*?)```/gi;

export function extractChairDirectives(rawText) {
  const src = String(rawText || '');
  const directives = [];
  const parseErrors = [];
  const stripped = src.replace(CHAIR_BLOCK_RE, (_, body) => {
    const trimmed = String(body || '').trim();
    if (!trimmed) return '';
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        directives.push(parsed);
      }
    } catch (err) {
      parseErrors.push(err.message);
    }
    return '';
  });
  const cleanText = stripped.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText, directives, parseErrors };
}

function buildStripOpsFromDirective(stripSpec) {
  if (!stripSpec || typeof stripSpec !== 'object') return [];
  if (typeof stripSpec.action === 'string') {
    return [stripSpec];
  }
  const ops = [];
  if (stripSpec.replace && typeof stripSpec.replace === 'object') {
    ops.push({ action: 'replace', ...stripSpec.replace });
  }
  if (Array.isArray(stripSpec.add)) {
    for (const entry of stripSpec.add) {
      if (entry && typeof entry === 'object' && entry.bucket && entry.text) {
        ops.push({ action: 'add', bucket: entry.bucket, text: entry.text });
      }
    }
  }
  if (Array.isArray(stripSpec.promote)) {
    for (const entry of stripSpec.promote) {
      if (typeof entry === 'string') {
        ops.push(entry.startsWith('s-') ? { action: 'promote', itemId: entry } : { action: 'promote', match: entry });
      } else if (entry && typeof entry === 'object') {
        ops.push({ action: 'promote', itemId: entry.id || entry.itemId, match: entry.match, bucket: entry.bucket, text: entry.text });
      }
    }
  }
  if (Array.isArray(stripSpec.move)) {
    for (const entry of stripSpec.move) {
      if (entry && typeof entry === 'object') {
        ops.push({
          action: 'move',
          itemId: entry.id || entry.itemId,
          match: entry.match,
          bucket: entry.bucket,
          toBucket: entry.toBucket || entry.to,
          text: entry.text,
        });
      }
    }
  }
  if (Array.isArray(stripSpec.update)) {
    for (const entry of stripSpec.update) {
      if (entry && typeof entry === 'object') {
        ops.push({
          action: 'update',
          itemId: entry.id || entry.itemId,
          match: entry.match,
          bucket: entry.bucket,
          toBucket: entry.toBucket || entry.to,
          text: entry.text,
        });
      }
    }
  }
  if (Array.isArray(stripSpec.remove)) {
    for (const entry of stripSpec.remove) {
      if (typeof entry === 'string') {
        ops.push(entry.startsWith('s-') ? { action: 'remove', itemId: entry } : { action: 'remove', match: entry });
      } else if (entry && typeof entry === 'object') {
        ops.push({ action: 'remove', itemId: entry.id || entry.itemId, match: entry.match, bucket: entry.bucket });
      }
    }
  }
  return ops;
}

function summarizeStripOps(ops) {
  const counts = { landed: 0, tries: 0, parked: 0, promoted: 0, moved: 0, updated: 0, removed: 0, replaced: 0 };
  for (const op of ops) {
    if (op.action === 'add' && counts[op.bucket] !== undefined) counts[op.bucket] += 1;
    else if (op.action === 'promote') counts.promoted += 1;
    else if (op.action === 'move') counts.moved += 1;
    else if (op.action === 'update') counts.updated += 1;
    else if (op.action === 'remove') counts.removed += 1;
    else if (op.action === 'replace') counts.replaced += 1;
  }
  const bits = [];
  if (counts.landed) bits.push(`+${counts.landed} landed`);
  if (counts.tries) bits.push(`+${counts.tries} try`);
  if (counts.parked) bits.push(`+${counts.parked} parked`);
  if (counts.promoted) bits.push(`${counts.promoted} promoted`);
  if (counts.moved) bits.push(`${counts.moved} moved`);
  if (counts.updated) bits.push(`${counts.updated} updated`);
  if (counts.removed) bits.push(`${counts.removed} removed`);
  if (counts.replaced) bits.push('strip synced');
  return bits;
}

export function combineClaudeAssistantMessages(messageTexts, resultText = '') {
  const parts = [];
  for (const raw of messageTexts || []) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    if (parts[parts.length - 1] !== clean) parts.push(clean);
  }
  const cleanResult = String(resultText || '').trim();
  if (cleanResult) {
    const last = parts[parts.length - 1] || '';
    if (!parts.length) {
      parts.push(cleanResult);
    } else if (cleanResult !== last && !last.includes(cleanResult)) {
      if (cleanResult.includes(last)) {
        parts[parts.length - 1] = cleanResult;
      } else {
        parts.push(cleanResult);
      }
    }
  }
  return parts.join('\n\n').trim();
}

/** Concise identity note for `--bare` API seats, which skip CLAUDE.md auto-discovery. */
export function buildSeatIdentityNote(agent) {
  return `You are ${agent.name} (${agent.role}) in ${agent.cwd}.\nRead your memory files if needed.`;
}

export function formatAttachmentLine(absPath) {
  return `[Attached image: ${absPath} — inspect with your image/file reading tool]`;
}

export function parseClaudeCost(resultObj) {
  if (!resultObj || resultObj.total_cost_usd === undefined || resultObj.total_cost_usd === null) return null;
  const n = Number(resultObj.total_cost_usd);
  return Number.isFinite(n) ? n : null;
}

function seatEnv(baseEnv, channel, agent) {
  return {
    ...baseEnv,
    MONTY_FLOOR: channel.id,
    FLOOR_SEAT: channel.id,
    FLOOR_SEAT_AGENT: agent.id,
    FLOOR_SEAT_MODE: 'seat',
  };
}

/** Exact `agy.exe` spawn spec. `--model` rides on EVERY turn, including `--conversation` resumes. */
export function buildAgyInvocation({
  agyBin,
  channel,
  agent,
  promptText,
  seat = {},
  fresh = false,
  resolved = {},
  extraDirs = [],
  baseEnv = process.env,
}) {
  const dirs = [...(Array.isArray(agent.addDirs) ? agent.addDirs : []), ...extraDirs].filter(Boolean);
  const args = [
    '-p', promptText,
    '--output-format', 'stream-json',
    '--dangerously-skip-permissions',
    ...(resolved.model ? ['--model', resolved.model] : []),
    ...dirs.flatMap((d) => ['--add-dir', d]),
    ...(fresh || !seat.sessionId ? [] : ['--conversation', seat.sessionId]),
  ];
  return {
    engine: 'agy',
    command: agyBin,
    args,
    env: seatEnv(baseEnv, channel, agent),
    cwd: agent.cwd,
    stdinText: null,
  };
}

/**
 * Exact `claude` spawn spec. `--model`/`--effort` ride on EVERY turn (fresh or `--resume`).
 * Always strips ANTHROPIC_API_KEY so Floor rooms run strictly on flat Claude Max, never metered API credits.
 */
export function buildClaudeInvocation({
  channel,
  agent,
  promptText,
  seat = {},
  fresh = false,
  resolved = {},
  extraDirs = [],
  baseEnv = process.env,
  sessionId = null,
}) {
  const resuming = !fresh && Boolean(seat.sessionId);
  const targetSessionId = resuming ? seat.sessionId : (sessionId || crypto.randomUUID());
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'bypassPermissions',
    ...(resolved.model ? ['--model', resolved.model] : []),
    ...(resolved.effort ? ['--effort', resolved.effort] : []),
    ...extraDirs.filter(Boolean).flatMap((d) => ['--add-dir', d]),
    resuming ? '--resume' : '--session-id',
    targetSessionId,
  ];
  const env = { ...seatEnv(baseEnv, channel, agent), CLAUDE_CODE_SESSION_ATTENDED: '0' };
  delete env.ANTHROPIC_API_KEY;
  return {
    engine: 'claude',
    command: 'claude',
    args,
    env,
    cwd: agent.cwd,
    stdinText: promptText,
    sessionId: targetSessionId,
    useApi: false,
  };
}

// `claude` is a .cmd shim on Windows, so it spawns through the shell; quote anything that isn't a plain token.
function quoteForShell(arg) {
  const s = String(arg);
  return /^[A-Za-z0-9_\-.:\\/=@+,]+$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`;
}

export function createTurnManager({
  store,
  sse,
  agents,
  human = { id: 'you', name: 'You' },
  agyBin,
  claudeBin = 'claude',
  grokBin = 'grok',
  framerId = null,
  getApiBase = null,
  runnerOverride = null,
  spawnImpl = spawn,
  modelCatalog = null,
  attachments = null,
  baseEnv = process.env,
}) {
  const humanId = human?.id || 'you';
  const humanName = human?.name || 'You';
  const running = new Map();      // channelId -> Map<agentId, { child, who, stopped, abort }>
  const queues = new Map();       // channelId -> Promise (serial chain of steps; a step is one turn or one parallel group)
  const epochs = new Map();       // channelId -> number (incremented on stop-all)
  const pendingLists = new Map(); // channelId -> Array<{ token, agentId, active, cancelled, parallel, groupId }>
  const agentLocks = new Map();   // `${channelId}|${agentId}` -> Promise (same seat never runs twice at once)

  const getEpoch = (channelId) => epochs.get(channelId) || 0;

  function runningFor(channelId) {
    let map = running.get(channelId);
    if (!map) {
      map = new Map();
      running.set(channelId, map);
    }
    return map;
  }

  function activeAgents(channelId) {
    return [...(running.get(channelId)?.keys() || [])];
  }

  function queueStatus(channelId) {
    return (pendingLists.get(channelId) || [])
      .filter((item) => !item.cancelled)
      .map((item) => item.agentId);
  }

  function queueItems(channelId) {
    return (pendingLists.get(channelId) || [])
      .filter((item) => !item.cancelled)
      .map((item) => ({
        token: item.token,
        agentId: item.agentId,
        active: Boolean(item.active),
        ...(item.parallel ? { parallel: true, groupId: item.groupId } : {}),
      }));
  }

  function emitQueue(channelId) {
    sse.emit(channelId, 'queue_update', {
      queued: queueStatus(channelId),
      items: queueItems(channelId),
      activeAgents: activeAgents(channelId),
    });
  }

  function addPending(channelId, agentId, extra = {}, { silent = false } = {}) {
    const item = { token: crypto.randomUUID(), agentId, active: false, cancelled: false, ...extra };
    const list = pendingLists.get(channelId) || [];
    list.push(item);
    pendingLists.set(channelId, list);
    if (!silent) emitQueue(channelId);
    return item;
  }

  function removePending(channelId, token) {
    const list = pendingLists.get(channelId);
    if (!list) return;
    const next = list.filter((item) => item.token !== token);
    if (next.length) pendingLists.set(channelId, next);
    else pendingLists.delete(channelId);
    emitQueue(channelId);
  }

  function clearQueue(channelId, { token = null } = {}) {
    const list = pendingLists.get(channelId);
    if (!list || !list.length) {
      return { cleared: 0, queued: [], items: [] };
    }
    let cleared = 0;
    const kept = [];
    for (const item of list) {
      const canDrop = !item.active && (token ? item.token === token : true);
      if (canDrop) {
        item.cancelled = true;
        cleared += 1;
      } else {
        kept.push(item);
      }
    }
    if (kept.length) pendingLists.set(channelId, kept);
    else pendingLists.delete(channelId);
    emitQueue(channelId);
    return { cleared, queued: queueStatus(channelId), items: queueItems(channelId) };
  }

  function speakerLabel(who) {
    if (who === humanId || who === 'you' || who === 'hunter') return humanName;
    return agents[who]?.name || who;
  }

  function messageBody(channelId, m) {
    const text = String(m.text || '');
    if (!Array.isArray(m.attachments) || !m.attachments.length) return text;
    const lines = m.attachments
      .map((a) => (attachments ? attachments.absPathFor(channelId, a) : a?.path))
      .filter(Boolean)
      .map(formatAttachmentLine);
    return [text, ...lines].filter(Boolean).join('\n');
  }

  function formatTranscript(channelId, messages) {
    return messages
      .filter((m) => !m.error)
      .map((m) => `${speakerLabel(m.who)}:\n${messageBody(channelId, m)}`)
      .join('\n\n');
  }
  function buildPrismControlsBlock(channel) {
    const apiBase = typeof getApiBase === 'function' ? getApiBase() : '';
    if (!apiBase) return '';
    const base = `${apiBase}/api/channels/${channel.id}/preview`;
    const active = channel.activePreview;
    const stagedLine = active
      ? (active.kind === 'web'
        ? `Staged now: "${active.title}" (${active.url})${active.contenderB ? ` vs Take B "${active.contenderB.title}" (${active.contenderB.url})` : ''} · rev ${active.revision || 1}`
        : `Staged now: image "${active.title}"`)
      : 'No preview staged yet.';
    return (
      `— The Prism (live preview & S-Pen co-build surface) —\n` +
      `${stagedLine}\n` +
      `Stage live page (or A | B): POST ${base} {"url":"http://127.0.0.1:PORT","title":"...","contenderBUrl":"..."}\n` +
      `Drop M1/M2/M3 pre-flight pins: POST ${base}/pins {"pins":[{"selector":"...","note":"...","contender":"A"}]}\n` +
      `Push live reload + mark replies: POST ${base}/reload {"summary":"...","resolvedMarks":[{"num":1,"reply":"..."}]}`
    );
  }

  function buildChairControlsBlock(channel, { closing = false } = {}) {
    const apiBase = typeof getApiBase === 'function' ? getApiBase() : '';
    const apiLine = apiBase
      ? `Room ID: ${channel.id} · Local Floor API: ${apiBase}`
      : `Room ID: ${channel.id}`;
    const base = `${apiBase || ''}/api/channels/${channel.id}`;
    const endpoint = `POST ${base}/next-door`;
    const nextDoorHint = closing
      ? `To attach a 1-tap Next Door button right under the closing receipts (pointing to a pre-staged next room or existing DM), either call ${endpoint} OR end your reply with a fenced \`\`\`floor-chair\`\`\` JSON block:\n` +
        `\`\`\`floor-chair\n{"nextDoor":{"channelId":"...","label":"Open #...","subtitle":"..."}}\n\`\`\`\n` +
        `(Use "channelName":"..." instead of "channelId" if easier; "nextDoor": null clears it.)`
      : `You can pre-stage a Next Door target anytime via ${endpoint} or a "nextDoor" entry in a \`\`\`floor-chair\`\`\` block.`;
    return (
      `— Chair Controls (Managing Chair only · auto-applied & hidden from ${humanName}) —\n` +
      `${apiLine}\n` +
      `${nextDoorHint}`
    );
  }

  function formatPeerSaveReceipts(channel, selfId) {
    const peers = (channel.members || []).filter((m) => m !== selfId && agents[m] && !agents[m].disabled);
    if (!peers.length) return '';
    const lines = peers.map((id) => {
      const name = agents[id]?.name || id;
      const saved = Boolean(channel.seats?.[id]?.saved);
      return `- ${name}: ${saved ? 'Saved ✓' : 'Not saved / failed'}`;
    });
    return `— Peer Save Receipts —\n${lines.join('\n')}`;
  }

  function buildPrompt(channel, agent, fresh, { closing = false, parallelPeers = [] } = {}) {
    const seat = (channel.seats && channel.seats[agent.id]) || { sessionId: null, seen: 0, turns: 0 };
    const from = fresh ? 0 : Math.min(seat.seen || 0, channel.messages.length);
    // Own lines after the cursor already live in this seat's session (they only appear after parallel swings).
    const slice = channel.messages
      .slice(from)
      .filter((m) => !m.error && (fresh || m.who !== agent.id));
    const isFramer = Boolean(framerId && agent.id === framerId);
    const transcript = (msgs) => formatTranscript(channel.id, msgs);
    const hasAttachments = slice.some((m) => Array.isArray(m.attachments) && m.attachments.length);
    const parallelNote = parallelPeers.length
      ? `\n\n(Parallel swing: ${parallelPeers.map((p) => agents[p]?.name || p).join(', ')} ${parallelPeers.length === 1 ? 'is' : 'are'} answering at the same time, so you won't see their reply until your next turn.)`
      : '';

    let text;
    if (closing) {
      const unseenLabel = fresh ? 'Room transcript' : 'Unseen messages since your last turn';
      const unseenSection = slice.length ? `— ${unseenLabel} —\n\n${transcript(slice)}` : '';
      if (isFramer) {
        const stagedNext = channel.nextDoor
          ? `(Already staged Next Door: "${channel.nextDoor.label}" → ${channel.nextDoor.targetChannelId}. Keep it, replace it, or set "nextDoor": null to clear.)`
          : '';
        const body = [
          formatPeerSaveReceipts(channel, agent.id),
          unseenSection,
          [buildChairControlsBlock(channel, { closing: true }), stagedNext].filter(Boolean).join('\n'),
        ].filter(Boolean).join('\n\n');
        text =
          `⟪The Floor · Closing Room "${channel.name}" (Managing Chair — Closing Last)⟫\n\n` +
          `${body}\n\n` +
          `${humanName} is closing this room. You close LAST so you can verify every peer's Saved ✓ receipt above. ` +
          `Save what landed (and any parked ideas or updates that belong in your memory) into your own memory files now, ` +
          `attach a 1-tap Next Door target if there is a clear next room or DM for ${humanName}, ` +
          `and reply in 1–2 short lines confirming what you saved (and flag any peer whose save failed).`;
      } else {
        text =
          `⟪The Floor · Closing Room "${channel.name}"⟫` +
          `${unseenSection ? `\n\n${unseenSection}` : ''}\n\n` +
          `${humanName} is closing this room. Save what landed (and any parked ideas or updates that belong in your memory) into your own memory files now. ` +
          `Reply in 1–2 short lines confirming what you saved so ${humanName} sees your Saved receipt.`;
      }
    } else if (channel.kind === 'dm') {
      const prismChunk = (fresh || channel.activePreview) ? buildPrismControlsBlock(channel) : '';
      const prismSuffix = prismChunk ? `\n\n${prismChunk}` : '';
      if (fresh) {
        if (slice.length === 1 && (slice[0].who === humanId || slice[0].who === 'you')) {
          text = `⟪The Floor · DM from ${humanName}'s phone⟫${prismSuffix}\n\n${messageBody(channel.id, slice[0])}`;
        } else {
          text =
            `⟪The Floor · DM "${channel.name}" · restoring full context⟫${prismSuffix}\n\n` +
            `— Conversation so far —\n\n${transcript(slice)}\n\n— Your turn —`;
        }
      } else if (slice.length === 1 && (slice[0].who === humanId || slice[0].who === 'you')) {
        text = `${prismChunk ? `${prismChunk}\n\n` : ''}${messageBody(channel.id, slice[0])}`;
      } else {
        text = `${prismChunk ? `${prismChunk}\n\n` : ''}— New messages —\n\n${transcript(slice)}\n\n— Your turn —`;
      }
    } else {
      const chairControlsChunk = isFramer ? `\n\n${buildChairControlsBlock(channel, { closing: false })}` : '';
      const prismBlock = (fresh || channel.activePreview) ? buildPrismControlsBlock(channel) : '';
      const prismChunk = prismBlock ? `\n\n${prismBlock}` : '';
      if (fresh) {
        const participants = [humanName, ...channel.members.map((m) => agents[m]?.name || m)].join(', ');
        const body = slice.length
          ? transcript(slice)
          : `(No messages yet — ${humanName} asked you to open or frame the room.)`;
        const chairCue = isFramer && slice.length === 0
          ? ` You are the room's Managing Chair: lay out a crisp 4-part opening (State Lock guardrail, what this room is/isn\'t, current footing & roles, and suggested first button to tap), then stop and wait for ${humanName}.`
          : '';
        text =
          `⟪The Floor · Room "${channel.name}"⟫\n\n` +
          `You are in a group room chaired by ${humanName} with ${participants}. ${humanName} taps whose turn it is, and right now it's yours. ` +
          `Below is the entire room so far in exact order; every other agent in this room sees the same transcript, so nothing is hidden. ` +
          `Treat ideas in an open room as live proposals—hold permanent memory file writes until Close Room (State Lock) so everyone can challenge ideas freely.${chairCue} ` +
          `Your reply goes straight into the room word for word—keep it crisp and readable for ${humanName}'s phone. Your memory and tools are yours to use as in any chat.` +
          `${chairControlsChunk}${prismChunk}${parallelNote}\n\n— Room so far —\n\n${body}\n\n— Your turn —`;
      } else if (slice.length === 0) {
        const tapCue = isFramer
          ? `No new messages since your last turn; ${humanName} tapped you as Managing Chair to ground the room—sum up what's settled vs still open, check for drift / shallow agreement / agents boxing each other in, translate dense AI talk into plain human footing, and suggest one crisp next tap.`
          : `No new messages since your last turn; ${humanName} tapped you to add your read or follow up.`;
        text =
          `⟪The Floor · Room "${channel.name}"⟫${chairControlsChunk}${prismChunk}${parallelNote}\n\n` +
          `${tapCue}\n\n— Your turn —`;
      } else {
        const noHumanSinceLast = isFramer && slice.every((m) => (m.who !== humanId && m.who !== 'you'));
        const tapCue = noHumanSinceLast
          ? `Your turn again (${humanName} tapped you as Managing Chair with no new message—ground the room in plain English: what's settled vs still open, check for drift/shallow agreement/handcuffs, and suggest the next tap). Everything said since your last turn:`
          : `Your turn again. Everything said since your last turn:`;
        text =
          `⟪The Floor · Room "${channel.name}"⟫${chairControlsChunk}${prismChunk}${parallelNote}\n\n` +
          `${tapCue}\n\n${transcript(slice)}\n\n— Your turn —`;
      }
    }

    return { text, from, to: channel.messages.length, hasAttachments };
  }

  /** First message after the prompt cutoff this seat has NOT seen (a peer/${humanName} line that landed mid-turn). */
  function nextSeenCursor(messages, cutoff, agentId) {
    for (let i = cutoff; i < messages.length; i++) {
      const m = messages[i];
      if (m.who !== agentId && !m.error) return i;
    }
    return messages.length;
  }

  function pushActivity(channelId, agentId, did, act) {
    if (!act) return;
    if (did[did.length - 1] === act) return;
    did.push(act);
    const cur = store.getChannel(channelId);
    const t = cur?.thinkingBySeat?.[agentId];
    if (t) {
      store.setSeatThinking(channelId, agentId, { ...t, activity: did.slice(-8) });
    }
    sse.emit(channelId, 'activity', { who: agentId, activity: act, did: did.slice(-8) });
  }
  function runAgy(invocation, { onDelta, onActivity, onChild, seat }) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(invocation.command, invocation.args, {
          cwd: invocation.cwd,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: invocation.env,
        });
      } catch (err) {
        resolve({ ok: false, text: '', sessionId: seat.sessionId || null, errText: err.message, hadResult: false });
        return;
      }
      onChild(child);

      let buf = '';
      let errText = '';
      let streamedText = '';
      let finalText = '';
      let sessionId = seat.sessionId || null;
      let isError = false;
      let timedOut = false;
      const seenActivitySteps = new Set();

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, TURN_LIMIT_MS);

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let j;
          try { j = JSON.parse(line); } catch { continue; }

          if (j.event === 'init' && j.conversation_id) {
            sessionId = j.conversation_id;
          } else if (j.event === 'step_update' && j.step_update) {
            const su = j.step_update;
            if (su.conversation_id) sessionId = su.conversation_id;
            if (su.step_type === 'agent_response') {
              if (su.text_delta) {
                streamedText += su.text_delta;
                onDelta(su.text_delta, streamedText);
              }
            } else if (su.step_type && !['user_input', 'system_message'].includes(su.step_type)) {
              const key = `${su.step_index ?? ''}:${su.step_type}:${su.tool_name || ''}`;
              if (!seenActivitySteps.has(key)) {
                seenActivitySteps.add(key);
                onActivity(describeAgyStep(su));
              }
            }
          } else if (j.event === 'result' && j.result) {
            sessionId = j.result.conversation_id || sessionId;
            if (typeof j.result.response === 'string') finalText = j.result.response;
            if (j.result.status && j.result.status !== 'SUCCESS') isError = true;
          }
        }
      });

      child.stderr.on('data', (chunk) => {
        errText += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        errText += err.message;
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        const text = (finalText || streamedText).trim();
        resolve({
          ok: !timedOut && !isError && code === 0 && Boolean(text),
          text,
          sessionId,
          errText: timedOut ? 'Timed out after 20 minutes' : errText.trim(),
          hadResult: Boolean(finalText),
          costUsd: null,
        });
      });
    });
  }

  function runClaude(invocation, { onDelta, onActivity, onChild }) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(invocation.command, invocation.args.map(quoteForShell), {
          cwd: invocation.cwd,
          shell: true,
          windowsHide: true,
          env: invocation.env,
        });
      } catch (err) {
        resolve({ ok: false, text: '', sessionId: invocation.sessionId, errText: err.message, hadResult: false });
        return;
      }
      onChild(child);
      child.stdin.end(invocation.stdinText);

      let buf = '';
      let errText = '';
      let streamedText = '';
      let lastMsgId = null;
      const completedMessages = [];
      let resultObj = null;
      let sessionId = invocation.sessionId;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, TURN_LIMIT_MS);

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let j;
          try { j = JSON.parse(line); } catch { continue; }

          if (j.type === 'assistant') {
            const msgId = j.message?.id || null;
            const textBlocks = [];
            for (const block of j.message?.content || []) {
              if (block.type === 'tool_use') {
                onActivity(describeClaudeTool(block));
              } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
                textBlocks.push(block.text);
              }
            }
            const combinedText = textBlocks.join('\n\n');
            if (combinedText) {
              if (msgId && lastMsgId && msgId !== lastMsgId) {
                if (streamedText.trim()) completedMessages.push(streamedText.trim());
                streamedText = '';
                lastMsgId = msgId;
              } else if (msgId && !lastMsgId) {
                lastMsgId = msgId;
              }
              if (combinedText !== streamedText) {
                const delta = combinedText.startsWith(streamedText)
                  ? combinedText.slice(streamedText.length)
                  : combinedText;
                streamedText = combinedText;
                const displayFull = combineClaudeAssistantMessages([...completedMessages, streamedText]);
                onDelta(delta, displayFull);
              }
            }
          } else if (j.type === 'result') {
            resultObj = j;
            if (j.session_id) sessionId = j.session_id;
          }
        }
      });

      child.stderr.on('data', (chunk) => {
        errText += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        errText += err.message;
      });

      child.on('close', () => {
        clearTimeout(timer);
        const allAssistantTexts = streamedText.trim()
          ? [...completedMessages, streamedText.trim()]
          : [...completedMessages];
        const text = combineClaudeAssistantMessages(allAssistantTexts, resultObj?.result || '');
        const isError = Boolean(resultObj?.is_error);
        resolve({
          ok: !timedOut && !isError && Boolean(text),
          text,
          sessionId,
          errText: timedOut ? 'Timed out after 20 minutes' : (errText.trim() || (isError ? text : '')),
          hadResult: Boolean(resultObj),
          costUsd: parseClaudeCost(resultObj),
        });
      });
    });
  }

    function recordSpend() {}

  async function withAgentLock(channelId, agentId, fn) {
    const key = `${channelId}|${agentId}`;
    const prev = agentLocks.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => { release = r; });
    const chained = prev.then(() => mine);
    agentLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (agentLocks.get(key) === chained) agentLocks.delete(key);
    }
  }

  function runTurn(channelId, agentId, opts = {}) {
    return withAgentLock(channelId, agentId, () => runTurnInner(channelId, agentId, opts));
  }
  async function runTurnInner(channelId, agentId, {
    forceFresh = false,
    closing = false,
    epoch = null,
    item = null,
    snapshot = null,
    parallelPeers = [],
  } = {}) {
    if ((epoch !== null && getEpoch(channelId) !== epoch) || item?.cancelled) {
      return { ok: false, stopped: true };
    }

    const live = store.getChannel(channelId);
    const agent = agents[agentId];
    if (!live || !agent || agent.disabled) return { ok: false, error: 'Unavailable agent or channel' };
    // Parallel swings build every prompt from the same pre-swing snapshot so peers stay blind to each other.
    const channel = snapshot ? { ...live, messages: snapshot.messages, seats: snapshot.seats } : live;

    const seat = (channel.seats && channel.seats[agentId]) || { sessionId: null, seen: 0, turns: 0, saved: false };
    const fresh = forceFresh || !seat.sessionId;
    const engine = agent.engine === 'agy' ? 'agy' : 'claude';
    const spec = store.getEffectiveModel(live, agentId);
    const resolved = resolveSeatModel(engine, spec, modelCatalog ? modelCatalog.peekAgyCatalog() : null);
    const prompt = buildPrompt(channel, agent, fresh, { closing, parallelPeers });
    const promptText = prompt.text;
    const startedAt = Date.now();
    const did = [];
    const baseMeta = {
      model: resolved.model,
      modelLabel: resolved.modelLabel,
      effort: resolved.effort,
      useApi: false,
    };

    store.logPrompt(channelId, {
      at: new Date(startedAt).toISOString(),
      who: agentId,
      session: seat.sessionId || null,
      fresh,
      closing,
      parallel: parallelPeers.length > 0,
      model: resolved.model,
      effort: resolved.effort,
      useApi: resolved.useApi,
      from: prompt.from + 1,
      to: prompt.to,
      prompt: promptText,
    });

    const thinking = {
      who: agentId,
      since: new Date(startedAt).toISOString(),
      activity: [],
      closing,
      ...baseMeta,
      ...(parallelPeers.length ? { parallel: true } : {}),
    };
    store.setSeatThinking(channelId, agentId, thinking);

    const entry = { child: null, who: agentId, stopped: false, abort: null };
    runningFor(channelId).set(agentId, entry);
    sse.emit(channelId, 'turn_start', {
      who: agentId,
      since: thinking.since,
      closing,
      parallel: parallelPeers.length > 0,
      ...baseMeta,
      activeAgents: activeAgents(channelId),
    });

    const onDelta = (delta, fullText) => {
      if (entry.stopped) return;
      sse.emit(channelId, 'delta', { who: agentId, delta, text: fullText });
    };

    const onActivity = (act) => {
      if (entry.stopped) return;
      pushActivity(channelId, agentId, did, act);
    };

    const onChild = (child) => {
      entry.child = child;
      if (entry.stopped) killTree(child);
    };

    const extraDirs = prompt.hasAttachments && attachments ? [attachments.channelDir(channelId)] : [];
    let outcome = null;
    let invocation = null;
    try {
      invocation = engine === 'agy'
        ? buildAgyInvocation({ agyBin, channel: live, agent, promptText, seat, fresh, resolved, extraDirs, baseEnv })
        : buildClaudeInvocation({
          channel: live,
          agent,
          promptText,
          seat,
          fresh,
          resolved,
                              extraDirs,
          baseEnv,
        });
    } catch (err) {
      // hadResult: true so a refused invocation never triggers the stale-session retry.
      outcome = { ok: false, text: '', errText: err.message, hadResult: true };
    }

    if (!outcome) {
      if (runnerOverride) {
        outcome = await runnerOverride({
          channel,
          agent,
          prompt: promptText,
          fresh,
          closing,
          seat,
          model: { ...baseMeta, spec },
          invocation,
          parallel: parallelPeers.length > 0,
          parallelPeers,
          emitDelta: onDelta,
          emitActivity: onActivity,
          registerStop: (fn) => { entry.abort = fn; },
        });
      } else if (engine === 'agy') {
        outcome = await runAgy(invocation, { onDelta, onActivity, onChild, seat });
      } else {
        outcome = await runClaude(invocation, { onDelta, onActivity, onChild });
      }
    }

    const wasStopped = entry.stopped || Boolean(item?.cancelled) || (epoch !== null && getEpoch(channelId) !== epoch);
    const runMap = running.get(channelId);
    if (runMap && runMap.get(agentId) === entry) {
      runMap.delete(agentId);
      if (!runMap.size) running.delete(channelId);
    }

    if (
      !wasStopped &&
      !fresh &&
      !outcome.hadResult &&
      !outcome.ok &&
      /session|resume|conversation/i.test(outcome.errText || '')
    ) {
      store.updateSeat(channelId, agentId, { sessionId: null });
      return runTurnInner(channelId, agentId, { forceFresh: true, closing, epoch, item, snapshot, parallelPeers });
    }

    store.setSeatThinking(channelId, agentId, null);

    if (wasStopped) {
      sse.emit(channelId, 'turn_end', { ok: false, stopped: true, who: agentId, activeAgents: activeAgents(channelId) });
      return { ok: false, stopped: true };
    }

    const costUsd = resolved.useApi && typeof outcome.costUsd === 'number' && Number.isFinite(outcome.costUsd)
      ? outcome.costUsd
      : null;
    const meta = { ...baseMeta, costUsd };

    if (outcome.ok && outcome.text) {
      const ms = Date.now() - startedAt;
      let finalMessageText = outcome.text;
      let chairOps = [];
      let chairMutatedChannel = false;

      if (channel.kind === 'room' && framerId && agentId === framerId) {
        const { cleanText, directives } = extractChairDirectives(outcome.text);
        if (directives.length) {
          for (const d of directives) {
            // Legacy strip directives are still absorbed silently so raw JSON never leaks into the room.
            if (d.strip) {
              const ops = buildStripOpsFromDirective(d.strip);
              if (ops.length) {
                try {
                  store.mutateStrip(channelId, { action: 'batch', ops, by: agentId }, { soft: true });
                  chairMutatedChannel = true;
                  const summaryBits = summarizeStripOps(ops);
                  if (summaryBits.length) {
                    chairOps.push(`Strip: ${summaryBits.join(', ')}`);
                  }
                } catch {}
              }
            }
            if (Object.prototype.hasOwnProperty.call(d, 'nextDoor')) {
              if (d.nextDoor === null) {
                store.clearNextDoor(channelId);
                chairMutatedChannel = true;
                chairOps.push('Next Door cleared');
              } else if (d.nextDoor && typeof d.nextDoor === 'object') {
                try {
                  const updated = store.setNextDoor(channelId, { ...d.nextDoor, setBy: agentId });
                  chairMutatedChannel = true;
                  if (updated?.nextDoor?.label) {
                    chairOps.push(`Next Door: ${updated.nextDoor.label}`);
                  }
                } catch {}
              }
            }
          }
          finalMessageText = cleanText || (chairOps.length ? chairOps.join(' · ') : 'Updated room state.');
        } else if (cleanText && cleanText !== outcome.text) {
          finalMessageText = cleanText;
        }
      }

      const saved = store.appendMessage(channelId, {
        who: agentId,
        text: finalMessageText,
        ms,
        did,
        chairOps,
        meta,
      });
      const updatedChannel = store.updateSeat(channelId, agentId, {
        sessionId: outcome.sessionId || seat.sessionId || null,
        seen: nextSeenCursor(saved.channel.messages, prompt.to, agentId),
        turns: (seat.turns || 0) + 1,
        ...(closing ? { saved: true } : {}),
      });
      sse.emit(channelId, 'message', saved.message);
      recordSpend(channelId, agentId, meta);
      if (closing) {
        sse.emit(channelId, 'seat_saved', { who: agentId, saved: true });
        sse.emit(channelId, 'channel_updated', { channel: updatedChannel });
      } else if (chairMutatedChannel) {
        sse.emit(channelId, 'channel_updated', { channel: updatedChannel });
      }
      sse.emit(channelId, 'turn_end', {
        ok: true,
        who: agentId,
        message: saved.message,
        activeAgents: activeAgents(channelId),
      });
      return { ok: true, message: saved.message };
    }

    const lastAct = did.length ? ` (last step: ${did[did.length - 1]})` : '';
    const baseReason = outcome.errText || 'No response returned';
    const reason = shortText(
      /timed out/i.test(baseReason) && lastAct ? `${baseReason}${lastAct}` : baseReason,
      200
    );
    const errMsg = store.appendMessage(channelId, {
      who: agentId,
      text: `${agent.name} couldn't finish: ${reason}`,
      error: true,
      did,
      meta,
    });
    sse.emit(channelId, 'message', errMsg.message);
    recordSpend(channelId, agentId, meta);
    sse.emit(channelId, 'turn_end', { ok: false, who: agentId, error: reason, activeAgents: activeAgents(channelId) });
    return { ok: false, error: reason };
  }
  function chain(channelId, step, onCrash) {
    const prev = queues.get(channelId) || Promise.resolve();
    const next = prev
      .then(step)
      .catch((err) => {
        if (typeof onCrash === 'function') onCrash();
        return { ok: false, error: err.message };
      });
    queues.set(channelId, next);
    next.then(() => {
      if (queues.get(channelId) === next) queues.delete(channelId);
    });
    return next;
  }

  function enqueue(channelId, agentId, { closing = false } = {}) {
    const myEpoch = getEpoch(channelId);
    const item = addPending(channelId, agentId);
    return chain(channelId, async () => {
      try {
        if (item.cancelled || getEpoch(channelId) !== myEpoch) {
          return { ok: false, stopped: true };
        }
        item.active = true;
        emitQueue(channelId);
        return await runTurn(channelId, agentId, { closing, epoch: myEpoch, item });
      } finally {
        removePending(channelId, item.token);
      }
    }, () => removePending(channelId, item.token));
  }

  /**
   * Parallel swing: distinct agents run concurrently as ONE step of the channel chain. Every seat's prompt
   * is built from the same snapshot taken before any of them starts, so they stay blind to each other's
   * in-flight reply; the per-agent lock keeps any single seat strictly serialized.
   */
  function enqueueParallel(channelId, agentIds, { closing = false } = {}) {
    const unique = [...new Set((agentIds || []).filter((id) => agents[id] && !agents[id].disabled))];
    if (!unique.length) return Promise.resolve([]);
    if (unique.length === 1) {
      return enqueue(channelId, unique[0], { closing }).then((r) => [{ who: unique[0], ...r }]);
    }
    const myEpoch = getEpoch(channelId);
    const groupId = crypto.randomUUID();
    const items = unique.map((agentId) => addPending(channelId, agentId, { parallel: true, groupId }, { silent: true }));
    emitQueue(channelId);
    const dropAll = () => items.forEach((it) => removePending(channelId, it.token));

    return chain(channelId, async () => {
      const runnable = items.filter((it) => !it.cancelled);
      if (getEpoch(channelId) !== myEpoch || !runnable.length) {
        dropAll();
        return unique.map((who) => ({ who, ok: false, stopped: true }));
      }
      for (const it of items) {
        if (it.cancelled) removePending(channelId, it.token);
      }
      const snapshot = store.getChannel(channelId);
      for (const it of runnable) it.active = true;
      emitQueue(channelId);
      const runIds = runnable.map((it) => it.agentId);
      const results = await Promise.all(runnable.map((it) =>
        runTurn(channelId, it.agentId, {
          closing,
          epoch: myEpoch,
          item: it,
          snapshot,
          parallelPeers: runIds.filter((id) => id !== it.agentId),
        })
          .catch((err) => ({ ok: false, error: err.message }))
          .finally(() => removePending(channelId, it.token))
          .then((r) => ({ who: it.agentId, ...r }))
      ));
      const byWho = new Map(results.map((r) => [r.who, r]));
      return unique.map((who) => byWho.get(who) || { who, ok: false, stopped: true });
    }, dropAll);
  }

  function closeRoom(channelId) {
    const ch = store.getChannel(channelId);
    if (!ch || ch.kind !== 'room') {
      return Promise.resolve({ ok: false, error: 'Not a group room' });
    }
    if (ch.closing) {
      return Promise.resolve({ ok: false, error: 'Room is already closing' });
    }

    const myEpoch = getEpoch(channelId);
    const members = orderCloseMembers(ch.members, agents, framerId);
    const closingCh = store.setClosing(channelId, true);
    sse.emit(channelId, 'room_closing', { channelId, members });
    sse.emit(channelId, 'channel_updated', { channel: closingCh });

    const results = [];
    const promises = members.map((memberId) =>
      enqueue(channelId, memberId, { closing: true }).then((r) => {
        results.push({ who: memberId, ...r });
        return r;
      })
    );

    const finalize = Promise.all(promises).then(() => {
      if (getEpoch(channelId) !== myEpoch) {
        const aborted = store.setClosing(channelId, false);
        sse.emit(channelId, 'channel_updated', { channel: aborted });
        return { ok: false, stopped: true, results };
      }
      const closed = store.setClosed(channelId, new Date().toISOString(), { archive: true });
      sse.emit(channelId, 'room_closed', { channel: closed, results });
      sse.emit(channelId, 'channel_updated', { channel: closed });
      return { ok: true, channel: closed, results };
    });

    return finalize;
  }

  function haltEntry(entry) {
    entry.stopped = true;
    if (typeof entry.abort === 'function') {
      try { entry.abort(); } catch {}
    }
    if (entry.child) {
      killTree(entry.child);
    }
  }

  /**
   * Stop one seat (`{ agentId }`: kills its running turn + drops its queued turns while peers keep going)
   * or everything (no agentId: kills every running seat and clears the whole queue).
   */
  function stop(channelId, { agentId = null } = {}) {
    if (agentId) {
      const list = pendingLists.get(channelId) || [];
      let cancelledQueued = 0;
      for (const item of list) {
        if (item.agentId === agentId && !item.cancelled) {
          item.cancelled = true;
          if (!item.active) cancelledQueued += 1;
        }
      }
      const kept = list.filter((item) => !(item.agentId === agentId && !item.active));
      if (kept.length) pendingLists.set(channelId, kept);
      else pendingLists.delete(channelId);
      emitQueue(channelId);

      const entry = running.get(channelId)?.get(agentId);
      if (!entry) {
        return { stopped: false, stoppedAgents: [], cancelledQueued };
      }
      haltEntry(entry);
      store.setSeatThinking(channelId, agentId, null);
      return { stopped: true, stoppedAgents: [agentId], cancelledQueued };
    }

    epochs.set(channelId, getEpoch(channelId) + 1);
    const pending = pendingLists.get(channelId) || [];
    for (const item of pending) item.cancelled = true;
    const cancelledQueued = pending.filter((i) => !i.active).length;
    pendingLists.delete(channelId);
    emitQueue(channelId);

    const entries = [...(running.get(channelId)?.values() || [])];
    const ch = store.getChannel(channelId);
    if (ch?.closing) {
      store.setClosing(channelId, false);
    }

    store.clearThinking(channelId);
    if (!entries.length) {
      sse.emit(channelId, 'turn_end', { ok: false, stopped: true, activeAgents: [] });
      return { stopped: false, stoppedAgents: [], cancelledQueued };
    }
    for (const entry of entries) haltEntry(entry);
    return { stopped: true, stoppedAgents: entries.map((e) => e.who), cancelledQueued };
  }

  return {
    enqueue,
    enqueueParallel,
    closeRoom,
    stop,
    clearQueue,
    queueStatus,
    queueItems,
    activeAgents,
    isRunning: (id) => Boolean(running.get(id)?.size),
  };
}
