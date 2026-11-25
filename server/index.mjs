import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AGENTS,
  AGY_BIN,
  CLAUDE_BIN,
  COCKPIT,
  FOUNDRY_CONTEXT_PATH,
  FRAMER_ID,
  GROK_BIN,
  HOST,
  HUMAN,
  LINK_ME,
  LINK_URL,
  PORT,
  SHORT_NAME,
  STATE_DIR,
  TITLE,
} from './config.mjs';
import { createCockpitClient } from './cockpit.mjs';
import { guardRequest } from './security.mjs';
import { createStore } from './store.mjs';
import { createSseHub } from './sse.mjs';
import { createTurnManager } from './runners.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..', 'web');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function avatarFallbackSvg(agent) {
  const name = agent?.name || '?';
  const letter = name.charAt(0).toUpperCase();
  const color = agent?.color || '#c3e04a';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect width="128" height="128" rx="64" fill="#1e1f22"/>
  <circle cx="64" cy="64" r="58" fill="${color}" fill-opacity="0.16" stroke="${color}" stroke-width="4"/>
  <text x="64" y="78" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-size="56" font-weight="700" fill="${color}">${letter}</text>
</svg>`;
}

function formatQuoteBlock(headerLine, bodyText, note) {
  const cleanBody = String(bodyText || '').replace(/\r\n/g, '\n').trimEnd();
  const quotedLines = (cleanBody ? cleanBody.split('\n') : [''])
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
  const cleanNote = typeof note === 'string' ? note.trim() : '';
  const block = `> **${headerLine}**\n${quotedLines}`;
  return cleanNote ? `${block}\n\n${cleanNote}` : block;
}

export function createServer({
  stateDir = STATE_DIR,
  agents = AGENTS,
  human = HUMAN,
  title = TITLE,
  shortName = SHORT_NAME,
  framerId = undefined,
  cockpitConfig = undefined,
  agyBin = AGY_BIN,
  grokBin = GROK_BIN,
  claudeBin = CLAUDE_BIN,
  runnerOverride = null,
  linkUrl = LINK_URL,
  linkMe = LINK_ME,
  foundryContextPath = FOUNDRY_CONTEXT_PATH,
  cockpitFetch = fetch,
  port = PORT,
  host = HOST,
} = {}) {
  const resolvedHuman = {
    id: human?.id || 'you',
    name: human?.name || 'You',
    initial: human?.initial || (human?.name || 'You').charAt(0).toUpperCase(),
  };

  const enabledAgentIds = Object.keys(agents).filter((id) => agents[id] && !agents[id].disabled);
  const resolvedFramerId = framerId !== undefined
    ? (framerId && agents[framerId] && !agents[framerId].disabled ? framerId : null)
    : (agents[FRAMER_ID] && !agents[FRAMER_ID].disabled
      ? FRAMER_ID
      : (enabledAgentIds[0] || null));

  const resolvedCockpit = cockpitConfig !== undefined
    ? {
        enabled: Boolean(cockpitConfig?.enabled),
        linkEnabled: Boolean(cockpitConfig?.enabled && (cockpitConfig?.linkUrl || linkUrl)),
        foundryEnabled: Boolean(cockpitConfig?.enabled && (cockpitConfig?.foundryContextPath || foundryContextPath)),
        linkUrl: cockpitConfig?.linkUrl ?? linkUrl,
        linkMe: cockpitConfig?.linkMe ?? linkMe,
        foundryContextPath: cockpitConfig?.foundryContextPath ?? foundryContextPath,
      }
    : {
        enabled: COCKPIT.enabled,
        linkEnabled: COCKPIT.enabled && Boolean(linkUrl),
        foundryEnabled: COCKPIT.enabled && Boolean(foundryContextPath),
        linkUrl,
        linkMe,
        foundryContextPath,
      };

  const store = createStore(stateDir, { agents, human: resolvedHuman });
  store.ensureSeedChannels();
  store.clearStaleRunningStates();

  const sse = createSseHub();
  const turnManager = createTurnManager({
    store,
    sse,
    agents,
    agyBin,
    grokBin,
    claudeBin,
    human: resolvedHuman,
    title,
    runnerOverride,
  });
  const cockpit = createCockpitClient({
    linkUrl: resolvedCockpit.linkUrl,
    linkMe: resolvedCockpit.linkMe,
    foundryContextPath: resolvedCockpit.foundryContextPath,
    fetchImpl: cockpitFetch,
  });

  const publicAgents = Object.values(agents).map((a) => ({
    id: a.id,
    name: a.name,
    role: a.role,
    color: a.color,
    engine: a.engine || 'claude',
    disabled: !!a.disabled,
    avatarUrl: `/api/avatars/${encodeURIComponent(a.id)}`,
  }));

  const brandAgentId = resolvedFramerId || enabledAgentIds[0] || null;
  const brandAvatarUrl = brandAgentId ? `/api/avatars/${encodeURIComponent(brandAgentId)}` : '/api/avatars/brand';

  const publicConfig = {
    title,
    shortName,
    human: resolvedHuman,
    framerId: resolvedFramerId,
    framerName: resolvedFramerId ? agents[resolvedFramerId]?.name : null,
    brandAvatarUrl,
    cockpit: {
      enabled: resolvedCockpit.enabled,
      linkEnabled: resolvedCockpit.linkEnabled,
      foundryEnabled: resolvedCockpit.foundryEnabled,
      linkMe: resolvedCockpit.linkMe,
    },
  };

  function resolveTargets(ch, speak) {
    const enabledMembers = ch.members.filter((who) => agents[who] && !agents[who].disabled);
    if (Array.isArray(speak)) {
      if (speak.includes('all')) return enabledMembers;
      const seen = new Set();
      return speak.filter((who) => {
        if (!enabledMembers.includes(who) || seen.has(who)) return false;
        seen.add(who);
        return true;
      });
    }
    if (ch.kind === 'dm' && ch.agentId && enabledMembers.includes(ch.agentId)) {
      return [ch.agentId];
    }
    return [];
  }

  let actualPort = port;

  const server = http.createServer(async (req, res) => {
    try {
      if (!guardRequest(req, res)) return;

      const parsed = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = parsed.pathname;
      const method = req.method || 'GET';

      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, service: 'monty-floor', title, port: actualPort });
      }

      if (method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, publicConfig);
      }

      if (method === 'GET' && pathname === '/api/agents') {
        return sendJson(res, 200, { agents: publicAgents });
      }

      if (method === 'GET' && pathname === '/manifest.json') {
        return sendJson(res, 200, {
          name: title,
          short_name: shortName,
          description: `Multi-agent command center (${title})`,
          start_url: '/',
          scope: '/',
          display: 'standalone',
          background_color: '#111214',
          theme_color: '#111214',
          icons: [
            {
              src: brandAvatarUrl,
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any maskable',
            },
          ],
        });
      }

      if (method === 'GET' && pathname === '/api/avatars/brand') {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        });
        return res.end(avatarFallbackSvg({ name: title, color: '#c3e04a' }));
      }

      const avatarMatch = pathname.match(/^\/api\/avatars\/([a-z0-9_-]+)$/);
      if (method === 'GET' && avatarMatch) {
        const agent = agents[avatarMatch[1]];
        if (!agent) return sendJson(res, 404, { error: 'Agent not found' });
        if (agent.avatar && fs.existsSync(agent.avatar)) {
          const ext = path.extname(agent.avatar).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'public, max-age=3600',
          });
          fs.createReadStream(agent.avatar).pipe(res);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        });
        return res.end(avatarFallbackSvg(agent));
      }

      if (method === 'GET' && pathname === '/api/events') {
        return sse.subscribe('*', res);
      }

      if (method === 'GET' && pathname === '/api/channels') {
        return sendJson(res, 200, { channels: store.listChannels() });
      }

      if (method === 'POST' && pathname === '/api/channels') {
        const body = await readBody(req);
        try {
          const channel = store.createChannel({
            kind: body.kind || 'dm',
            agentId: body.agentId,
            name: body.name,
            members: body.members,
          });
          const openingText = typeof body.openingText === 'string' ? body.openingText.trim() : '';
          if (openingText) {
            const openingWho = (typeof body.openingWho === 'string' && agents[body.openingWho])
              ? body.openingWho
              : resolvedHuman.id;
            const saved = store.appendMessage(channel.id, { who: openingWho, text: openingText });
            sse.emit(channel.id, 'message', saved.message);
          }
          const targetFramer = typeof body.frameWithAgent === 'string'
            ? body.frameWithAgent
            : (body.frameWithMonty ? (resolvedFramerId || 'monty') : null);
          if (targetFramer && channel.members.includes(targetFramer) && agents[targetFramer] && !agents[targetFramer].disabled) {
            turnManager.enqueue(channel.id, targetFramer);
          }
          const latest = store.getChannel(channel.id);
          sse.emit(channel.id, 'channel_created', { channel: latest });
          return sendJson(res, 201, latest);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      const channelMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)$/);
      if (channelMatch) {
        const id = channelMatch[1];
        if (method === 'GET') {
          const ch = store.getChannel(id);
          return ch
            ? sendJson(res, 200, { ...ch, queued: turnManager.queueStatus(id) })
            : sendJson(res, 404, { error: 'Channel not found' });
        }
        if (method === 'PATCH') {
          const body = await readBody(req);
          const updated = store.updateChannel(id, body);
          if (!updated) return sendJson(res, 404, { error: 'Channel not found' });
          sse.emit(id, 'channel_updated', { channel: updated });
          return sendJson(res, 200, updated);
        }
      }

      const msgMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/messages$/);
      if (method === 'POST' && msgMatch) {
        const id = msgMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });

        const body = await readBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) return sendJson(res, 400, { error: 'Message text is required' });

        const saved = store.appendMessage(id, { who: resolvedHuman.id, text });
        sse.emit(id, 'message', saved.message);

        const targets = resolveTargets(ch, body.speak);
        for (const agentId of targets) {
          turnManager.enqueue(id, agentId);
        }

        return sendJson(res, 201, { message: saved.message, queued: targets });
      }

      const speakMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/speak$/);
      if (method === 'POST' && speakMatch) {
        const id = speakMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });

        const body = await readBody(req);
        const targets = Array.isArray(body.speak) ? resolveTargets(ch, body.speak) : [];
        if (!targets.length) {
          return sendJson(res, 400, { error: 'At least one enabled member is required in speak' });
        }
        for (const agentId of targets) {
          turnManager.enqueue(id, agentId);
        }
        return sendJson(res, 200, { ok: true, queued: targets });
      }

      const stripMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/strip$/);
      if (method === 'POST' && stripMatch) {
        const id = stripMatch[1];
        if (!store.getChannel(id)) return sendJson(res, 404, { error: 'Channel not found' });
        const body = await readBody(req);
        const updated = store.mutateStrip(id, body);
        sse.emit(id, 'channel_updated', { channel: updated });
        return sendJson(res, 200, updated);
      }

      const closeMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/close$/);
      if (method === 'POST' && closeMatch) {
        const id = closeMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });
        if (ch.kind !== 'room') return sendJson(res, 400, { error: 'Only group rooms can be closed' });
        if (ch.closing) return sendJson(res, 409, { error: 'Room is already closing' });
        turnManager.closeRoom(id).catch(() => {});
        return sendJson(res, 202, { ok: true, closing: true, members: ch.members });
      }

      const stopMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/stop$/);
      if (method === 'POST' && stopMatch) {
        const id = stopMatch[1];
        if (!store.getChannel(id)) return sendJson(res, 404, { error: 'Channel not found' });
        const stopped = turnManager.stop(id);
        return sendJson(res, 200, { ok: true, stopped });
      }

      const streamMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/stream$/);
      if (method === 'GET' && streamMatch) {
        const id = streamMatch[1];
        if (!store.getChannel(id)) return sendJson(res, 404, { error: 'Channel not found' });
        return sse.subscribe(id, res);
      }

      const quoteMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/quote$/);
      if (method === 'POST' && quoteMatch) {
        const id = quoteMatch[1];
        const targetCh = store.getChannel(id);
        if (!targetCh) return sendJson(res, 404, { error: 'Target channel not found' });

        const body = await readBody(req);
        if (!body.sourceChannelId || !body.messageId) {
          return sendJson(res, 400, { error: 'sourceChannelId and messageId are required' });
        }
        const srcCh = store.getChannel(body.sourceChannelId);
        if (!srcCh) return sendJson(res, 404, { error: 'Source channel not found' });
        const srcMsg = srcCh.messages.find((m) => m.id === body.messageId);
        if (!srcMsg) return sendJson(res, 404, { error: 'Source message not found' });

        const isHumanMsg = srcMsg.who === resolvedHuman.id || srcMsg.who === 'you';
        const authorName = isHumanMsg ? resolvedHuman.name : (agents[srcMsg.who]?.name || srcMsg.who);
        const sourceLabel = srcCh.kind === 'room' ? `#${srcCh.name}` : `DM: ${srcCh.name}`;
        const text = formatQuoteBlock(`Quoted from ${authorName} (${sourceLabel}):`, srcMsg.text, body.note);
        const saved = store.appendMessage(id, {
          who: resolvedHuman.id,
          text,
          quote: {
            source: 'floor',
            sourceChannelId: srcCh.id,
            sourceChannelName: srcCh.name,
            sourceChannelKind: srcCh.kind,
            sourceMessageId: srcMsg.id,
            authorWho: srcMsg.who,
            authorName,
          },
        });
        sse.emit(id, 'message', saved.message);

        const targets = Array.isArray(body.speak) ? resolveTargets(targetCh, body.speak) : [];
        for (const agentId of targets) {
          turnManager.enqueue(id, agentId);
        }
        return sendJson(res, 201, { ok: true, targetChannelId: id, message: saved.message, queued: targets });
      }

      const pullLinkMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/pull-link$/);
      if (method === 'POST' && pullLinkMatch) {
        const id = pullLinkMatch[1];
        const targetCh = store.getChannel(id);
        if (!targetCh) return sendJson(res, 404, { error: 'Target channel not found' });

        const body = await readBody(req);
        const item = await cockpit.getLinkItem(body.itemId);
        const parts = [];
        if (item.note) parts.push(item.note);
        if (Array.isArray(item.replies) && item.replies.length) {
          const last = item.replies[item.replies.length - 1];
          parts.push(`Latest reply (#${last.n} from ${last.from}):\n${last.text}`);
        }
        const toList = Array.isArray(item.to) ? item.to.join(', ') : '';
        const header = `From the Link #${item.id} ("${item.title || 'Untitled'}") · ${item.from} → ${toList}:`;
        const text = formatQuoteBlock(header, parts.join('\n\n') || '(no text)', body.note);
        const saved = store.appendMessage(id, {
          who: resolvedHuman.id,
          text,
          quote: {
            source: 'link',
            linkItemId: item.id,
            title: item.title || '',
            from: item.from,
          },
        });
        sse.emit(id, 'message', saved.message);

        const targets = Array.isArray(body.speak) ? resolveTargets(targetCh, body.speak) : [];
        for (const agentId of targets) {
          turnManager.enqueue(id, agentId);
        }
        return sendJson(res, 201, { ok: true, targetChannelId: id, message: saved.message, queued: targets });
      }

      if (method === 'GET' && pathname === '/api/cockpit') {
        if (!resolvedCockpit.enabled) {
          return sendJson(res, 200, {
            ok: true,
            enabled: false,
            fetchedAt: new Date().toISOString(),
            link: { ok: false, disabled: true, waitingCount: 0, waiting: [], openItems: [], builds: [], agents: [] },
            foundry: { ok: false, disabled: true, focus: [], flags: [], projects: [] },
          });
        }
        const snapshot = await cockpit.getSnapshot();
        return sendJson(res, 200, { enabled: true, ...snapshot });
      }

      if (method === 'POST' && pathname === '/api/link/post') {
        const body = await readBody(req);
        const item = await cockpit.postToLink(body);
        return sendJson(res, 201, { ok: true, item });
      }

      if (method === 'POST' && pathname === '/api/link/reply') {
        const body = await readBody(req);
        const result = await cockpit.replyToLink(body);
        return sendJson(res, 201, { ok: true, ...result });
      }

      if (method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(WEB_DIR, rel);
        if (!resolved.startsWith(WEB_DIR + path.sep) && resolved !== WEB_DIR) {
          return sendJson(res, 403, { error: 'Forbidden' });
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          const headers = { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' };
          if (['.html', '.css', '.js', '.json'].includes(ext)) {
            headers['Cache-Control'] = 'no-cache';
          }
          res.writeHead(200, headers);
          fs.createReadStream(resolved).pipe(res);
          return;
        }
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err.status || 500;
      if (!res.headersSent) {
        sendJson(res, status, { error: err.message || 'Internal server error' });
      }
    }
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        actualPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve({ port: actualPort, host });
      });
    });
  }

  function close() {
    sse.close();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, store, sse, turnManager, config: publicConfig, start, close };
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  const app = createServer();
  app.start().then(({ host, port }) => {
    console.log(`${TITLE} listening on http://${host}:${port} (state: ${STATE_DIR})`);
  }).catch((err) => {
    console.error(`Failed to start ${TITLE}:`, err);
    process.exit(1);
  });

  const shutdown = () => {
    app.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
