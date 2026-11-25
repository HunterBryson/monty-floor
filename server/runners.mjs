import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const TURN_LIMIT_MS = 20 * 60 * 1000;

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

function describeGrokTool(ev) {
  const rawName = ev.tool_name || ev.name || ev.tool?.name || ev.data?.name || ev.tool_call?.name || 'Tool';
  const clean = String(rawName).replace(/_/g, ' ').trim();
  return shortText(clean.charAt(0).toUpperCase() + clean.slice(1), 50);
}

/**
 * Parse one newline-delimited output line from `grok --output-format streaming-json`
 * (or plain text if Grok emits non-JSON output).
 */
export function parseGrokLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line) return { kind: 'ignore' };

  let j;
  try {
    j = JSON.parse(line);
  } catch {
    return { kind: 'plain', text: rawLine };
  }

  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    return { kind: 'ignore' };
  }

  const sessionId =
    j.session_id ||
    j.sessionId ||
    j.conversation_id ||
    j.data?.session_id ||
    j.data?.sessionId ||
    j.result?.session_id ||
    null;

  const evType = String(j.type || j.event || j.kind || '').toLowerCase();

  if (evType === 'error' || j.is_error === true || (j.error && !j.result)) {
    const msg = typeof j.error === 'string'
      ? j.error
      : (j.error?.message || j.message || j.text || 'Grok error');
    return { kind: 'error', error: String(msg), sessionId };
  }

  // Claude-compatible assistant message shape if emitted
  if (evType === 'assistant' && Array.isArray(j.message?.content)) {
    const texts = [];
    const activities = [];
    for (const block of j.message.content) {
      if (block?.type === 'tool_use') activities.push(describeClaudeTool(block));
      else if (block?.type === 'text' && typeof block.text === 'string' && block.text) texts.push(block.text);
    }
    return { kind: 'assistant_blocks', texts, activities, msgId: j.message?.id || null, sessionId };
  }

  if (['tool_call', 'tool_use', 'tool_start', 'tool'].includes(evType)) {
    return { kind: 'activity', activity: describeGrokTool(j), sessionId };
  }

  if (['thought', 'thinking', 'reasoning', 'status'].includes(evType)) {
    const label = j.status || j.label || (evType === 'status' ? j.message : null);
    return { kind: 'activity', activity: label ? shortText(label, 50) : 'Thinking', sessionId };
  }

  if (['delta', 'text_delta', 'content_delta', 'message_delta', 'response_delta', 'chunk'].includes(evType)) {
    const delta = j.delta?.text ?? j.delta?.content ?? (typeof j.delta === 'string' ? j.delta : null)
      ?? j.text_delta ?? j.text ?? j.content ?? j.data?.delta ?? j.data?.text ?? '';
    if (typeof delta === 'string' && delta) {
      return { kind: 'delta', delta, sessionId };
    }
    return { kind: 'meta', sessionId };
  }

  if (['result', 'final', 'done', 'stop', 'complete', 'completed', 'response'].includes(evType)) {
    const finalText =
      (typeof j.result === 'string' ? j.result : j.result?.response ?? j.result?.text ?? j.result?.content) ??
      (typeof j.response === 'string' ? j.response : null) ??
      (typeof j.output === 'string' ? j.output : null) ??
      (typeof j.text === 'string' ? j.text : null) ??
      (typeof j.content === 'string' ? j.content : null) ??
      '';
    return { kind: 'result', text: String(finalText || ''), sessionId };
  }

  if (['content', 'text', 'message', 'assistant_message'].includes(evType)) {
    const text = typeof j.content === 'string'
      ? j.content
      : (typeof j.text === 'string' ? j.text : (typeof j.message === 'string' ? j.message : ''));
    if (text) return { kind: 'message', text, sessionId };
  }

  // Fallback for delta/text objects with no recognized type tag
  if (typeof j.text_delta === 'string' && j.text_delta) {
    return { kind: 'delta', delta: j.text_delta, sessionId };
  }
  if (typeof j.delta === 'string' && j.delta) {
    return { kind: 'delta', delta: j.delta, sessionId };
  }
  if (sessionId) {
    return { kind: 'meta', sessionId };
  }
  return { kind: 'ignore' };
}

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } catch {
    try { child.kill(); } catch {}
  }
}

function formatStripBlock(strip, { alwaysShow = false } = {}) {
  const landed = (strip?.landed || []).map((it) => `- ${it.text}`);
  const tries = (strip?.tries || []).map((it) => `- ${it.text}`);
  const parked = (strip?.parked || []).map((it) => `- ${it.text}`);
  const hasAny = landed.length || tries.length || parked.length;
  if (!hasAny && !alwaysShow) return '';
  const parts = ['— Live Room Strip —'];
  parts.push(`Landed:\n${landed.length ? landed.join('\n') : '(none)'}`);
  parts.push(`Try / Riff:\n${tries.length ? tries.join('\n') : '(none)'}`);
  parts.push(`Parked:\n${parked.length ? parked.join('\n') : '(none)'}`);
  return parts.join('\n');
}

export function createTurnManager({
  store,
  sse,
  agents,
  agyBin,
  grokBin = 'grok',
  claudeBin = 'claude',
  human = { id: 'you', name: 'You' },
  title = "Monty's Floor",
  runnerOverride = null,
}) {
  const running = new Map();      // channelId -> { child, who, stopped, abort }
  const queues = new Map();       // channelId -> Promise
  const epochs = new Map();       // channelId -> number (incremented on stop)
  const pendingLists = new Map(); // channelId -> Array<{ token, agentId }>

  const humanId = human?.id || 'you';
  const humanName = human?.name || 'You';
  const isHumanWho = (who) => who === humanId || who === 'you';

  const getEpoch = (channelId) => epochs.get(channelId) || 0;

  function queueStatus(channelId) {
    return (pendingLists.get(channelId) || []).map((item) => item.agentId);
  }

  function emitQueue(channelId) {
    sse.emit(channelId, 'queue_update', { queued: queueStatus(channelId) });
  }

  function addPending(channelId, agentId) {
    const token = crypto.randomUUID();
    const list = pendingLists.get(channelId) || [];
    list.push({ token, agentId });
    pendingLists.set(channelId, list);
    emitQueue(channelId);
    return token;
  }

  function removePending(channelId, token) {
    const list = pendingLists.get(channelId);
    if (!list) return;
    const next = list.filter((item) => item.token !== token);
    if (next.length) pendingLists.set(channelId, next);
    else pendingLists.delete(channelId);
    emitQueue(channelId);
  }

  function speakerLabel(who) {
    if (isHumanWho(who)) return humanName;
    return agents[who]?.name || who;
  }

  function formatTranscript(messages) {
    return messages
      .filter((m) => !m.error)
      .map((m) => `${speakerLabel(m.who)}:\n${m.text}`)
      .join('\n\n');
  }

  function buildPrompt(channel, agent, fresh, { closing = false } = {}) {
    const seat = (channel.seats && channel.seats[agent.id]) || { sessionId: null, seen: 0, turns: 0 };
    const from = fresh ? 0 : Math.min(seat.seen || 0, channel.messages.length);
    const slice = channel.messages.slice(from).filter((m) => !m.error);

    let text;
    if (closing) {
      const stripBlock = formatStripBlock(channel.strip, { alwaysShow: true });
      const unseenLabel = fresh ? 'Room transcript' : 'Unseen messages since your last turn';
      const unseenSection = slice.length
        ? `\n\n— ${unseenLabel} —\n\n${formatTranscript(slice)}`
        : '';
      text =
        `⟪${title} · Closing Room "${channel.name}"⟫\n\n` +
        `${stripBlock}${unseenSection}\n\n` +
        `${humanName} is closing this room. Save what landed (and any parked items or updates that belong in your memory) into your own memory files now. ` +
        `Reply in 1–2 short lines confirming what you saved so ${humanName} sees your Saved receipt.`;
    } else if (channel.kind === 'dm') {
      if (fresh) {
        if (slice.length === 1 && isHumanWho(slice[0].who)) {
          text = `⟪${title} · DM from ${humanName}⟫\n\n${slice[0].text}`;
        } else {
          text =
            `⟪${title} · DM "${channel.name}" · restoring full context⟫\n\n` +
            `— Conversation so far —\n\n${formatTranscript(slice)}\n\n— Your turn —`;
        }
      } else if (slice.length === 1 && isHumanWho(slice[0].who)) {
        text = slice[0].text;
      } else {
        text = `— New messages —\n\n${formatTranscript(slice)}\n\n— Your turn —`;
      }
    } else {
      const stripBlock = formatStripBlock(channel.strip, { alwaysShow: false });
      const stripChunk = stripBlock ? `\n\n${stripBlock}` : '';
      if (fresh) {
        const participants = [humanName, ...channel.members.map((m) => agents[m]?.name || m)].join(', ');
        const body = slice.length
          ? formatTranscript(slice)
          : `(No messages yet — ${humanName} asked you to open or frame the room.)`;
        text =
          `⟪${title} · Room "${channel.name}"⟫\n\n` +
          `You are in a group room chaired by ${humanName} with ${participants}. ${humanName} taps whose turn it is, and right now it's yours. ` +
          `Below is the entire room so far in exact order; every other agent in this room sees the same transcript, so nothing is hidden. ` +
          `Your reply goes straight into the room word for word—keep it crisp and readable. Your full memory and tools are yours to use as in any chat.` +
          `${stripChunk}\n\n— Room so far —\n\n${body}\n\n— Your turn —`;
      } else if (slice.length === 0) {
        text =
          `⟪${title} · Room "${channel.name}"⟫${stripChunk}\n\n` +
          `No new messages since your last turn; ${humanName} tapped you to add your read or follow up.\n\n— Your turn —`;
      } else {
        text =
          `⟪${title} · Room "${channel.name}"⟫${stripChunk}\n\n` +
          `Your turn again. Everything said since your last turn:\n\n${formatTranscript(slice)}\n\n— Your turn —`;
      }
    }

    return { text, from, to: channel.messages.length };
  }

  function pushActivity(channelId, did, act) {
    if (!act) return;
    if (did[did.length - 1] === act) return;
    did.push(act);
    const cur = store.getChannel(channelId);
    if (cur && cur.thinking) {
      store.setThinking(channelId, {
        ...cur.thinking,
        activity: did.slice(-8),
      });
    }
    sse.emit(channelId, 'activity', { who: cur?.thinking?.who, activity: act, did: did.slice(-8) });
  }

  function runAgy(channel, agent, promptText, seat, fresh, { onDelta, onActivity, onChild }) {
    return new Promise((resolve) => {
      const addArgs = Array.isArray(agent.addDirs)
        ? agent.addDirs.flatMap((d) => ['--add-dir', d])
        : [];
      const extraArgs = Array.isArray(agent.extraArgs) ? agent.extraArgs : [];
      const args = [
        '-p', promptText,
        '--output-format', 'stream-json',
        '--dangerously-skip-permissions',
        ...(agent.model ? ['--model', agent.model] : []),
        ...addArgs,
        ...(fresh || !seat.sessionId ? [] : ['--conversation', seat.sessionId]),
        ...extraArgs,
      ];

      const child = spawn(agyBin, args, {
        cwd: agent.cwd,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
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
        });
      });
    });
  }

  function runClaude(channel, agent, promptText, seat, fresh, { onDelta, onActivity, onChild }) {
    return new Promise((resolve) => {
      const targetSessionId = fresh || !seat.sessionId ? crypto.randomUUID() : seat.sessionId;
      const extraArgs = Array.isArray(agent.extraArgs) ? agent.extraArgs : [];
      const args = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--permission-mode', 'bypassPermissions',
        ...(agent.model ? ['--model', agent.model] : []),
        fresh || !seat.sessionId ? '--session-id' : '--resume',
        targetSessionId,
        ...extraArgs,
      ];

      const child = spawn(claudeBin, args, {
        cwd: agent.cwd,
        shell: true,
        windowsHide: true,
        env: { ...process.env, MONTY_FLOOR: channel.id, CLAUDE_CODE_SESSION_ATTENDED: '0' },
      });
      onChild(child);
      child.stdin.end(promptText);

      let buf = '';
      let errText = '';
      const segments = new Map(); // msgId -> text
      const segmentOrder = [];
      let anonCounter = 0;
      let lastFullText = '';
      let resultObj = null;
      let sessionId = targetSessionId;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, TURN_LIMIT_MS);

      const getAccumulatedText = () =>
        segmentOrder.map((k) => segments.get(k)).filter(Boolean).join('\n\n');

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
            const msgId = j.message?.id || `anon-${++anonCounter}`;
            const textBlocks = [];
            for (const block of j.message?.content || []) {
              if (block.type === 'tool_use') {
                onActivity(describeClaudeTool(block));
              } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
                textBlocks.push(block.text);
              }
            }
            const combinedText = textBlocks.join('\n\n').trim();
            if (combinedText) {
              if (!segments.has(msgId)) segmentOrder.push(msgId);
              segments.set(msgId, combinedText);
              const nextFull = getAccumulatedText();
              if (nextFull !== lastFullText) {
                const delta = nextFull.startsWith(lastFullText)
                  ? nextFull.slice(lastFullText.length)
                  : nextFull;
                lastFullText = nextFull;
                onDelta(delta, nextFull);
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
        const accumulated = getAccumulatedText().trim();
        const resultText = String(resultObj?.result || '').trim();
        const text = (accumulated.length > resultText.length ? accumulated : (resultText || accumulated)).trim();
        const isError = Boolean(resultObj?.is_error);
        resolve({
          ok: !timedOut && !isError && Boolean(text),
          text,
          sessionId,
          errText: timedOut ? 'Timed out after 20 minutes' : (errText.trim() || (isError ? text : '')),
          hadResult: Boolean(resultObj),
        });
      });
    });
  }

  function runGrok(channel, agent, promptText, seat, fresh, { onDelta, onActivity, onChild }) {
    return new Promise((resolve) => {
      const targetSessionId = fresh || !seat.sessionId ? crypto.randomUUID() : seat.sessionId;
      const outputFormat = agent.outputFormat === 'plain' ? 'plain' : 'streaming-json';
      const extraArgs = Array.isArray(agent.extraArgs) ? agent.extraArgs : [];
      const args = [
        '--no-auto-update',
        '-p',
        '--output-format', outputFormat,
        ...(agent.alwaysApprove === false ? [] : ['--always-approve']),
        ...(agent.model ? ['--model', agent.model] : []),
        fresh || !seat.sessionId ? '--session-id' : '--resume',
        targetSessionId,
        ...extraArgs,
      ];

      const useShell = !/[\\/]/.test(grokBin) || (process.platform === 'win32' && /\.(cmd|bat)$/i.test(grokBin));
      const child = spawn(grokBin, args, {
        cwd: agent.cwd,
        shell: useShell,
        windowsHide: true,
        env: { ...process.env, MONTY_FLOOR: channel.id },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      onChild(child);
      child.stdin.end(promptText);

      let buf = '';
      let errText = '';
      let streamedText = '';
      let finalText = '';
      let sessionId = targetSessionId;
      let isError = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, TURN_LIMIT_MS);

      const handleLine = (rawLine) => {
        if (outputFormat === 'plain') {
          streamedText += (streamedText ? '\n' : '') + rawLine;
          onDelta(rawLine + '\n', streamedText);
          return;
        }

        const parsed = parseGrokLine(rawLine);
        if (parsed.sessionId) sessionId = parsed.sessionId;

        if (parsed.kind === 'error') {
          isError = true;
          errText += (errText ? '\n' : '') + parsed.error;
        } else if (parsed.kind === 'activity') {
          onActivity(parsed.activity);
        } else if (parsed.kind === 'delta') {
          streamedText += parsed.delta;
          onDelta(parsed.delta, streamedText);
        } else if (parsed.kind === 'plain') {
          streamedText += (streamedText ? '\n' : '') + parsed.text;
          onDelta(parsed.text + '\n', streamedText);
        } else if (parsed.kind === 'message') {
          if (parsed.text && parsed.text !== streamedText) {
            const sep = streamedText ? '\n\n' : '';
            streamedText = streamedText.endsWith(parsed.text)
              ? streamedText
              : `${streamedText}${sep}${parsed.text}`;
            onDelta(parsed.text, streamedText);
          }
        } else if (parsed.kind === 'assistant_blocks') {
          for (const act of parsed.activities) onActivity(act);
          const joined = parsed.texts.join('\n\n').trim();
          if (joined) {
            const sep = streamedText ? '\n\n' : '';
            streamedText = `${streamedText}${sep}${joined}`;
            onDelta(joined, streamedText);
          }
        } else if (parsed.kind === 'result') {
          if (parsed.text) finalText = parsed.text;
        }
      };

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          handleLine(line);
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
        if (buf.trim()) handleLine(buf.replace(/\r$/, ''));
        const text = (finalText.length >= streamedText.length ? finalText : streamedText).trim() || finalText.trim() || streamedText.trim();
        resolve({
          ok: !timedOut && !isError && code === 0 && Boolean(text),
          text,
          sessionId,
          errText: timedOut ? 'Timed out after 20 minutes' : errText.trim(),
          hadResult: Boolean(finalText),
        });
      });
    });
  }

  async function runTurn(channelId, agentId, { forceFresh = false, closing = false, epoch = null } = {}) {
    if (epoch !== null && getEpoch(channelId) !== epoch) {
      return { ok: false, stopped: true };
    }

    const channel = store.getChannel(channelId);
    const agent = agents[agentId];
    if (!channel || !agent || agent.disabled) return { ok: false, error: 'Unavailable agent or channel' };

    const seat = (channel.seats && channel.seats[agentId]) || { sessionId: null, seen: 0, turns: 0, saved: false };
    const fresh = forceFresh || !seat.sessionId;
    const prompt = buildPrompt(channel, agent, fresh, { closing });
    const startedAt = Date.now();
    const did = [];

    store.logPrompt(channelId, {
      at: new Date(startedAt).toISOString(),
      who: agentId,
      session: seat.sessionId || null,
      fresh,
      closing,
      from: prompt.from + 1,
      to: prompt.to,
      prompt: prompt.text,
    });

    const thinking = { who: agentId, since: new Date(startedAt).toISOString(), activity: [], closing };
    store.setThinking(channelId, thinking);
    sse.emit(channelId, 'turn_start', { who: agentId, since: thinking.since, closing });

    const entry = { child: null, who: agentId, stopped: false, abort: null };
    running.set(channelId, entry);

    const onDelta = (delta, fullText) => {
      if (entry.stopped) return;
      sse.emit(channelId, 'delta', { who: agentId, delta, text: fullText });
    };

    const onActivity = (act) => {
      if (entry.stopped) return;
      pushActivity(channelId, did, act);
    };

    const onChild = (child) => {
      entry.child = child;
      if (entry.stopped) killTree(child);
    };

    let outcome;
    if (runnerOverride) {
      outcome = await runnerOverride({
        channel,
        agent,
        prompt: prompt.text,
        fresh,
        closing,
        seat,
        emitDelta: onDelta,
        emitActivity: onActivity,
        registerStop: (fn) => { entry.abort = fn; },
      });
    } else if (agent.engine === 'agy') {
      outcome = await runAgy(channel, agent, prompt.text, seat, fresh, { onDelta, onActivity, onChild });
    } else if (agent.engine === 'grok') {
      outcome = await runGrok(channel, agent, prompt.text, seat, fresh, { onDelta, onActivity, onChild });
    } else {
      outcome = await runClaude(channel, agent, prompt.text, seat, fresh, { onDelta, onActivity, onChild });
    }

    const wasStopped = entry.stopped || (epoch !== null && getEpoch(channelId) !== epoch);
    if (running.get(channelId) === entry) {
      running.delete(channelId);
    }

    if (
      !wasStopped &&
      !fresh &&
      !outcome.hadResult &&
      !outcome.ok &&
      /session|resume|conversation/i.test(outcome.errText || '')
    ) {
      store.updateSeat(channelId, agentId, { sessionId: null });
      return runTurn(channelId, agentId, { forceFresh: true, closing, epoch });
    }

    store.setThinking(channelId, null);

    if (wasStopped) {
      sse.emit(channelId, 'turn_end', { ok: false, stopped: true, who: agentId });
      return { ok: false, stopped: true };
    }

    if (outcome.ok && outcome.text) {
      const ms = Date.now() - startedAt;
      const saved = store.appendMessage(channelId, {
        who: agentId,
        text: outcome.text,
        ms,
        did,
      });
      const updatedChannel = store.updateSeat(channelId, agentId, {
        sessionId: outcome.sessionId || seat.sessionId || null,
        seen: saved.channel.messages.length,
        turns: (seat.turns || 0) + 1,
        ...(closing ? { saved: true } : {}),
      });
      sse.emit(channelId, 'message', saved.message);
      if (closing) {
        sse.emit(channelId, 'seat_saved', { who: agentId, saved: true });
        sse.emit(channelId, 'channel_updated', { channel: updatedChannel });
      }
      sse.emit(channelId, 'turn_end', { ok: true, who: agentId, message: saved.message });
      return { ok: true, message: saved.message };
    }

    const reason = shortText(outcome.errText || 'No response returned', 180);
    const errMsg = store.appendMessage(channelId, {
      who: agentId,
      text: `${agent.name} couldn't finish: ${reason}`,
      error: true,
      did,
    });
    sse.emit(channelId, 'message', errMsg.message);
    sse.emit(channelId, 'turn_end', { ok: false, who: agentId, error: reason });
    return { ok: false, error: reason };
  }

  function enqueue(channelId, agentId, { closing = false } = {}) {
    const myEpoch = getEpoch(channelId);
    const token = addPending(channelId, agentId);
    const prev = queues.get(channelId) || Promise.resolve();
    const next = prev
      .then(async () => {
        try {
          if (getEpoch(channelId) !== myEpoch) {
            return { ok: false, stopped: true };
          }
          return await runTurn(channelId, agentId, { closing, epoch: myEpoch });
        } finally {
          removePending(channelId, token);
        }
      })
      .catch((err) => {
        removePending(channelId, token);
        return { ok: false, error: err.message };
      });
    queues.set(channelId, next);
    next.then(() => {
      if (queues.get(channelId) === next) queues.delete(channelId);
    });
    return next;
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
    const members = ch.members.filter((m) => agents[m] && !agents[m].disabled);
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

  function stop(channelId) {
    epochs.set(channelId, getEpoch(channelId) + 1);
    pendingLists.delete(channelId);
    emitQueue(channelId);

    const active = running.get(channelId);
    const ch = store.getChannel(channelId);
    if (ch?.closing) {
      store.setClosing(channelId, false);
    }

    if (!active) {
      store.setThinking(channelId, null);
      sse.emit(channelId, 'turn_end', { ok: false, stopped: true });
      return false;
    }
    active.stopped = true;
    store.setThinking(channelId, null);
    if (typeof active.abort === 'function') {
      try { active.abort(); } catch {}
    }
    if (active.child) {
      killTree(active.child);
    }
    return true;
  }

  return {
    enqueue,
    closeRoom,
    stop,
    queueStatus,
    isRunning: (id) => running.has(id),
  };
}
