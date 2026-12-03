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
import { createTurnManager, orderCloseMembers } from './runners.mjs';
import {
  CLAUDE_EFFORTS,
  CLAUDE_MODELS,
  EFFORT_LEVELS,
  MODEL_CACHE_TTL_MS,
  configDefaultSpec,
  createModelCatalog,
  normalizeSeatModel,
  resolveSeatModel,
} from './models.mjs';
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_BYTES, createAttachmentStore } from './attachments.mjs';
import {
  DEFAULT_DISCOVER_PORTS,
  createPreviewProxy,
  createPreviewRegistry,
  discoverPreviewTargets,
  validatePreviewUrl,
} from './preview-proxy.mjs';
import {
  formatMarkupText,
  livingMarkSeeds,
  normalizeMarks,
  normalizePinReplies,
  normalizeViewport,
  parseSnapshot,
} from './preview-marks.mjs';
import { MAX_CROPS, captureAnnotatedPreview, isPng, normalizeCaptureViewport } from './preview-capture.mjs';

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
  '.gif': 'image/gif',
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
  framerId = FRAMER_ID,
  cockpitConfig = COCKPIT,
  agyBin = AGY_BIN,
  claudeBin = CLAUDE_BIN,
  grokBin = GROK_BIN,
  runnerOverride = null,
  linkUrl = LINK_URL,
  linkMe = LINK_ME,
  foundryContextPath = FOUNDRY_CONTEXT_PATH,
  cockpitFetch = fetch,
  port = PORT,
  host = HOST,
  spawnImpl = undefined,
  agyModelsLister = null,
  modelCacheTtlMs = MODEL_CACHE_TTL_MS,
  processEnv = process.env,
  previewDiscoverPorts = [],
  previewDiscoverDefaults = true,
  previewDiscoverTimeoutMs = 450,
  captureOverride = null,
  previewCapture = true,
  previewCaptureTimeoutMs = 15000,
  previewCaptureOptions = {},
  logger = console,
} = {}) {
  const humanInfo = {
    id: human?.id || 'you',
    name: human?.name || 'You',
    initial: human?.initial || (human?.name || 'Y').charAt(0).toUpperCase(),
  };
  const chairId = framerId && agents[framerId] && !agents[framerId].disabled ? framerId : null;
  const fallbackAuthor = chairId || Object.keys(agents)[0] || humanInfo.id;

  const store = createStore(stateDir, { agents });
  store.ensureSeedChannels();
  store.clearStaleRunningStates();

  let actualPort = port;

  const sse = createSseHub();
  const modelCatalog = createModelCatalog({ agyBin, lister: agyModelsLister, ttlMs: modelCacheTtlMs });
  const attachmentStore = createAttachmentStore(stateDir);
  const previewRegistry = createPreviewRegistry({ stateDir, store });
  const previewProxy = createPreviewProxy({ registry: previewRegistry });
  const turnManager = createTurnManager({
    store,
    sse,
    agents,
    human: humanInfo,
    framerId: chairId,
    agyBin,
    claudeBin,
    grokBin,
    getApiBase: () => `http://${host}:${actualPort}`,
    runnerOverride,
    ...(spawnImpl ? { spawnImpl } : {}),
    modelCatalog,
    attachments: attachmentStore,
    baseEnv: processEnv,
  });
  const effectiveLinkUrl = cockpitConfig?.linkUrl ?? linkUrl;
  const effectiveLinkMe = cockpitConfig?.linkMe ?? linkMe;
  const effectiveFoundryPath = cockpitConfig?.foundryContextPath ?? foundryContextPath;
  const cockpit = createCockpitClient({
    linkUrl: effectiveLinkUrl,
    linkMe: effectiveLinkMe,
    foundryContextPath: effectiveFoundryPath,
    fetchImpl: cockpitFetch,
  });

  const publicAgents = Object.values(agents).map((a) => ({
    id: a.id,
    name: a.name,
    role: a.role,
    color: a.color,
    engine: a.engine,
    disabled: !!a.disabled,
    avatarUrl: `/api/avatars/${encodeURIComponent(a.id)}`,
  }));

  const engineOf = (agent) => (agent?.engine === 'agy' ? 'agy' : (agent?.engine === 'grok' ? 'grok' : 'claude'));

  function describeSpec(agent, spec, agySnapshot) {
    const resolved = resolveSeatModel(engineOf(agent), spec, agySnapshot);
    return {
      model: spec.model,
      effort: spec.effort,
      useApi: false,
      source: spec.source,
      resolvedModel: resolved.model,
      modelLabel: resolved.modelLabel,
    };
  }

  function effectiveModelsFor(ch) {
    const snap = modelCatalog.peekAgyCatalog();
    const out = {};
    for (const memberId of ch.members || []) {
      const agent = agents[memberId];
      if (!agent) continue;
      out[memberId] = describeSpec(agent, store.getEffectiveModel(ch, memberId), snap);
    }
    return out;
  }

  /** Channel payload for HTTP/SSE: adds live seat models + in-memory running seats. */
  function decorateChannel(ch) {
    if (!ch) return ch;
    const activeAgents = turnManager.activeAgents(ch.id);
    const activeAgent = ch.thinking?.who && activeAgents.includes(ch.thinking.who)
      ? ch.thinking.who
      : (activeAgents[0] || null);
    return { ...ch, effectiveModels: effectiveModelsFor(ch), activeAgents, activeAgent };
  }

  async function buildModelsPayload({ force = false } = {}) {
    const agy = await modelCatalog.getAgyCatalog({ force });
    const saved = store.getModelDefaults();
    const defaults = {};
    for (const agent of Object.values(agents)) {
      const spec = saved[agent.id]
        ? { ...saved[agent.id], source: 'default' }
        : { ...configDefaultSpec(agent), source: 'config' };
      defaults[agent.id] = describeSpec(agent, spec, agy);
    }
    return {
      antigravity: {
        source: agy.source,
        fetchedAt: agy.fetchedAt,
        error: agy.error,
        families: agy.families,
        models: agy.models.map((m) => ({
          id: m.id,
          label: m.label,
          shortLabel: m.shortLabel,
          family: m.family,
          familyLabel: m.familyLabel,
          effort: m.effort,
          variant: m.variant,
        })),
      },
      claude: {
        efforts: [...CLAUDE_EFFORTS],
        models: CLAUDE_MODELS.map((m) => ({ ...m, efforts: [...m.efforts] })),
      },
      efforts: [...EFFORT_LEVELS],
      agents: Object.values(agents).map((a) => ({ id: a.id, name: a.name, engine: engineOf(a), disabled: !!a.disabled })),
      defaults,
      savedDefaults: saved,
      cacheTtlMs: modelCacheTtlMs,
    };
  }

  function dispatchTurns(channelId, targets, parallel) {
    const runParallel = parallel === true && targets.length > 1;
    if (runParallel) {
      turnManager.enqueueParallel(channelId, targets);
    } else {
      for (const agentId of targets) turnManager.enqueue(channelId, agentId);
    }
    return runParallel;
  }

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

  /** Human id or a known agent id; anything else falls back. */
  function previewAuthor(by, fallback) {
    const clean = typeof by === 'string' ? by.trim().toLowerCase() : '';
    if (clean === humanInfo.id || clean === 'you' || (clean && agents[clean])) return clean === 'you' ? humanInfo.id : clean;
    return fallback;
  }

  /** Proxy URL (`/__preview/<id>/x`, relative or absolute) -> real upstream URL; anything else unchanged. */
  function toUpstreamUrl(url) {
    const hit = previewRegistry.parseProxyUrl(url);
    return hit ? hit.upstreamUrl : url;
  }

  /** Short page route for agents: `/day?d=mon` whether given a proxy URL, upstream URL, or bare route. */
  function toPreviewRoute(url) {
    const hit = previewRegistry.parseProxyUrl(url);
    if (hit) return hit.route;
    try {
      const u = new URL(url);
      return `${u.pathname}${u.search}${u.hash}`;
    } catch {
      return url;
    }
  }

  function formatPreviewCard(p) {
    if (p.kind === 'image') {
      return `Staged an image preview: **${p.title}**\nOpen it in The Prism to ink and mark it up.`;
    }
    if (p.contenderB) {
      return `Staged an A | B preview: **${p.title}** vs **${p.contenderB.title}**\n` +
        `Take A: ${p.url}\nTake B: ${p.contenderB.url}\nOpen it in The Prism to compare, ink, and remix the best of both.`;
    }
    return `Staged a live preview: **${p.title}**\n${p.url}\nOpen it in The Prism to browse, ink, and mark it up.`;
  }

  const stripHash = (u) => String(u || '').split('#')[0];

  /** The upstream page a contender's marks were drawn on (first mark pageUrl on the same origin), else `fallback`. */
  function capturePageFor(groupMarks, fallback) {
    const base = validatePreviewUrl(fallback);
    for (const m of groupMarks) {
      if (!m.pageUrl) continue;
      const v = validatePreviewUrl(toUpstreamUrl(m.pageUrl));
      if (v.ok && base.ok && v.origin === base.origin) return v.href;
    }
    return base.ok ? base.href : null;
  }

  function savePng(channelId, buf, filename) {
    return attachmentStore.save(channelId, { mimeType: 'image/png', dataBase64: buf.toString('base64'), filename });
  }

  /**
   * Run 2x Chromium capture(s) for a web markup drop (Take A, plus Take B when B marks exist) and store the
   * PNGs. Never throws: failures come back as `warnings` so the DOM/CSS mark drop still posts cleanly.
   */
  async function captureForMarks(channelId, active, marks, { previewUrl, viewport }) {
    const warnings = [];
    const groups = [];
    const aMarks = marks.filter((m) => m.contender !== 'B');
    const bMarks = marks.filter((m) => m.contender === 'B');
    const viewportOk = viewport && typeof viewport === 'object';
    const vp = normalizeCaptureViewport(viewportOk ? viewport : null);
    let budgetB = Math.min(bMarks.length, aMarks.length ? Math.ceil(MAX_CROPS / 2) : MAX_CROPS);
    const budgetA = Math.min(aMarks.length, MAX_CROPS - budgetB);
    budgetB = Math.min(bMarks.length, MAX_CROPS - budgetA);
    const fallbackA = previewUrl && validatePreviewUrl(previewUrl).ok && validatePreviewUrl(previewUrl).origin === validatePreviewUrl(active.url).origin
      ? previewUrl
      : active.url;
    if (aMarks.length) groups.push({ contender: 'A', marks: aMarks, url: capturePageFor(aMarks, fallbackA), maxCrops: budgetA });
    if (bMarks.length) {
      if (active.contenderB) groups.push({ contender: 'B', marks: bMarks, url: capturePageFor(bMarks, active.contenderB.url), maxCrops: budgetB });
      else warnings.push('Take B marks were sent but no contender B is staged');
    }
    const runnable = groups.filter((g) => {
      if (g.url) return true;
      warnings.push(`Take ${g.contender}: no capturable preview URL`);
      return false;
    });
    const capture = captureOverride || captureAnnotatedPreview;
    const settled = await Promise.allSettled(runnable.map((g) => {
      // Only marks drawn on the captured page get inked (marks from other routes would land in the wrong spot).
      const onPage = g.marks.filter((m) => !m.pageUrl || stripHash(toUpstreamUrl(m.pageUrl)) === stripHash(g.url));
      const first = onPage.find((m) => m.scrollX || m.scrollY) || onPage[0] || {};
      return Promise.resolve().then(() => capture({
        ...previewCaptureOptions,
        url: g.url,
        viewport: vp,
        scrollX: first.scrollX || 0,
        scrollY: first.scrollY || 0,
        marks: onPage,
        timeoutMs: previewCaptureTimeoutMs,
        maxCrops: g.maxCrops,
        contender: g.contender,
        channelId,
      }));
    }));

    const out = { annotated: [], crops: [], beforeSnapshotUrl: null, beforeSnapshotUrlB: null, viewport: { ...vp, deviceScaleFactor: 2 } };
    const attachments = [];
    settled.forEach((s, i) => {
      const g = runnable[i];
      const tag = g.contender === 'B' ? 'take-b-' : (bMarks.length ? 'take-a-' : '');
      if (s.status === 'rejected') {
        const msg = s.reason?.message || String(s.reason);
        warnings.push(`Take ${g.contender} capture failed: ${msg}`);
        return;
      }
      const r = s.value || {};
      try {
        if (isPng(r.beforePng)) {
          const before = savePng(channelId, r.beforePng, `${tag}before-2x.png`);
          if (g.contender === 'B') out.beforeSnapshotUrlB = before.url;
          else out.beforeSnapshotUrl = before.url;
        }
        if (isPng(r.annotatedPng)) {
          const att = savePng(channelId, r.annotatedPng, `${tag}annotated-2x.png`);
          attachments.push(att);
          out.annotated.push({ contender: g.contender, id: att.id, url: att.url });
        } else {
          warnings.push(`Take ${g.contender}: capture returned no annotated PNG`);
        }
        for (const c of (Array.isArray(r.crops) ? r.crops : []).slice(0, g.maxCrops)) {
          if (!isPng(c?.buffer)) continue;
          const att = savePng(channelId, c.buffer, `${tag}mark-${c.num}-closeup-2x.png`);
          attachments.push(att);
          out.crops.push({ num: c.num, kind: c.kind || null, contender: g.contender, id: att.id, url: att.url, ...(c.clip ? { clip: c.clip } : {}) });
        }
      } catch (err) {
        warnings.push(`Take ${g.contender}: could not store capture (${err.message})`);
      }
    });
    out.crops.sort((a, b) => a.num - b.num);
    if (warnings.length) {
      try { logger?.warn?.(`[preview-capture] ${channelId}: ${warnings.join(' | ')}`); } catch {}
    }
    return { capture: out, attachments, warnings };
  }

  function emitPreviewReloaded(channelId, preview, { by, auto, resolved, summary }) {
    sse.emit(channelId, 'preview_reloaded', {
      channelId,
      revision: preview.revision,
      summary: summary ?? preview.lastReloadSummary ?? null,
      livingMarks: preview.livingMarks,
      resolved: resolved || [],
      beforeSnapshotUrl: preview.beforeSnapshotUrl,
      beforeSnapshotUrlB: preview.beforeSnapshotUrlB,
      lastReloadedAt: preview.lastReloadedAt,
      by,
      auto: Boolean(auto),
    });
  }

  /** A woken turn of a markup drop ended: auto-reload (or retire the seat) and broadcast. */
  function onLivingTurnEnd(channelId, messageId, agentId, result) {
    try {
      const out = store.finishLivingTurn(channelId, {
        agentId,
        messageId,
        ok: result?.ok === true,
        replyText: result?.message?.text || '',
      });
      if (!out) return;
      const { action } = out.result;
      if (action === 'reloaded') {
        emitPreviewReloaded(channelId, out.preview, { by: agentId, auto: true, resolved: out.result.resolved, summary: out.result.summary });
      } else if (action === 'idle') {
        sse.emit(channelId, 'preview_marks_status', {
          channelId,
          status: 'idle',
          agents: [],
          livingMarks: out.preview.livingMarks,
          messageId,
          revision: out.preview.revision,
        });
      }
      sse.emit(channelId, 'channel_updated', { channel: decorateChannel(out.channel) });
    } catch (err) {
      try { logger?.warn?.(`[preview-living] ${channelId}: ${err.message}`); } catch {}
    }
  }

  /** Same queueing as dispatchTurns, but every woken turn's result feeds the living-mark lifecycle. */
  function dispatchTrackedTurns(channelId, targets, parallel, messageId) {
    const runParallel = parallel === true && targets.length > 1;
    if (runParallel) {
      turnManager.enqueueParallel(channelId, targets)
        .then((results) => {
          for (const r of results || []) onLivingTurnEnd(channelId, messageId, r.who, r);
        })
        .catch(() => {});
    } else {
      for (const agentId of targets) {
        turnManager.enqueue(channelId, agentId)
          .then((r) => onLivingTurnEnd(channelId, messageId, agentId, r))
          .catch(() => {});
      }
    }
    return runParallel;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!guardRequest(req, res)) return;

      const parsed = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = parsed.pathname;
      const method = req.method || 'GET';

      // Same-origin preview proxy (/__preview/*), bridge script, and Referer escape hatch.
      if (previewProxy.handle(req, res, parsed)) return;

      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, service: 'monty-floor', title, port: actualPort });
      }

      if (method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, {
          title,
          shortName,
          human: humanInfo,
          framerId: chairId,
          cockpit: {
            enabled: Boolean(cockpitConfig?.enabled),
            linkEnabled: Boolean(cockpitConfig?.linkEnabled),
            foundryEnabled: Boolean(cockpitConfig?.foundryEnabled),
          },
          agents: publicAgents,
        });
      }

      if (method === 'GET' && pathname === '/api/agents') {
        return sendJson(res, 200, { agents: publicAgents });
      }

      const avatarMatch = pathname.match(/^\/api\/avatars\/([a-z0-9_-]+)$/);
      if (method === 'GET' && avatarMatch) {
        const key = avatarMatch[1];
        const agent = key === 'brand'
          ? (chairId && agents[chairId] ? agents[chairId] : { name: shortName || title, color: '#c3e04a' })
          : agents[key];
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

      if (method === 'GET' && pathname === '/api/models') {
        const force = parsed.searchParams.get('refresh') === '1';
        return sendJson(res, 200, await buildModelsPayload({ force }));
      }

      if (method === 'PATCH' && pathname === '/api/models/defaults') {
        const body = await readBody(req);
        const entries = body.defaults && typeof body.defaults === 'object' && !Array.isArray(body.defaults)
          ? Object.entries(body.defaults)
          : [[body.agentId, body]];
        if (!entries.length) return sendJson(res, 400, { error: 'agentId or defaults is required' });
        const agy = await modelCatalog.getAgyCatalog();
        const saved = store.getModelDefaults();
        // Validate every entry before writing any, so a bad entry never half-applies.
        const planned = [];
        for (const [agentId, input] of entries) {
          const agent = agents[agentId];
          if (!agent) return sendJson(res, 400, { error: `Unknown agent: ${agentId}` });
          if (input === null || input?.reset === true || input?.model === null) {
            planned.push([agentId, null]);
            continue;
          }
          const current = saved[agentId] || configDefaultSpec(agent);
          const spec = normalizeSeatModel(engineOf(agent), input || {}, { current, agyIds: agy.ids });
          planned.push([agentId, spec]);
        }
        for (const [agentId, spec] of planned) store.setModelDefault(agentId, spec);
        const payload = await buildModelsPayload();
        sse.emit('*', 'models_updated', { defaults: payload.defaults, savedDefaults: payload.savedDefaults });
        return sendJson(res, 200, { ok: true, ...payload });
      }

      const attachmentGet = pathname.match(/^\/api\/attachments\/(c-[a-z0-9-]+)\/([^/]+)$/);
      if (method === 'GET' && attachmentGet) {
        const found = attachmentStore.locate(attachmentGet[1], attachmentGet[2]);
        if (!found) return sendJson(res, 404, { error: 'Attachment not found' });
        res.writeHead(200, {
          'Content-Type': found.mimeType,
          'Content-Disposition': 'inline',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=86400',
        });
        fs.createReadStream(found.path).pipe(res);
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        return sse.subscribe('*', res);
      }

      if (method === 'GET' && pathname === '/api/preview/discover') {
        const all = parsed.searchParams.get('all') === '1';
        const ports = [
          ...(previewDiscoverDefaults ? DEFAULT_DISCOVER_PORTS : []),
          ...(Array.isArray(previewDiscoverPorts) ? previewDiscoverPorts : []),
        ];
        const staged = store.listActivePreviews().filter((s) => s.preview.kind === 'web');
        const result = await discoverPreviewTargets({
          ports,
          timeoutMs: previewDiscoverTimeoutMs,
          staged,
          selfPort: actualPort,
        });
        const keep = (t) => all || t.alive;
        return sendJson(res, 200, {
          targets: [...result.discovered.filter(keep), ...result.staged.filter(keep)],
          staged: result.staged,
          probedAt: new Date().toISOString(),
          timeoutMs: previewDiscoverTimeoutMs,
        });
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
            const openingWho =
              typeof body.openingWho === 'string' && agents[body.openingWho] && !agents[body.openingWho].disabled
                ? body.openingWho
                : humanInfo.id;
            const saved = store.appendMessage(channel.id, { who: openingWho, text: openingText });
            sse.emit(channel.id, 'message', saved.message);
          }
          const wantsFrame = Boolean(body.frameWithLead || body.frameWithMonty);
          if (wantsFrame && chairId && channel.members.includes(chairId) && agents[chairId] && !agents[chairId].disabled) {
            turnManager.enqueue(channel.id, chairId);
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
            ? sendJson(res, 200, { ...decorateChannel(ch), queued: turnManager.queueStatus(id), queuedItems: turnManager.queueItems(id) })
            : sendJson(res, 404, { error: 'Channel not found' });
        }
        if (method === 'PATCH') {
          const body = await readBody(req);
          const updated = store.updateChannel(id, body);
          if (!updated) return sendJson(res, 404, { error: 'Channel not found' });
          const decorated = decorateChannel(updated);
          sse.emit(id, 'channel_updated', { channel: decorated });
          return sendJson(res, 200, decorated);
        }
      }

      const modelsMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/models$/);
      if (method === 'PATCH' && modelsMatch) {
        const id = modelsMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });
        const body = await readBody(req);
        const agentId = typeof body.agentId === 'string' ? body.agentId : '';
        const agent = agents[agentId];
        if (!agent || !ch.members.includes(agentId)) {
          return sendJson(res, 400, { error: 'agentId must be a member of this channel' });
        }
        let updated;
        let savedAsDefault = false;
        if (body.reset === true || body.model === null) {
          updated = store.setChannelModel(id, agentId, null);
        } else {
          const agy = await modelCatalog.getAgyCatalog();
          const spec = normalizeSeatModel(
            engineOf(agent),
            { model: body.model, effort: body.effort },
            { current: store.getEffectiveModel(ch, agentId), agyIds: agy.ids }
          );
          updated = store.setChannelModel(id, agentId, spec);
          if (body.saveAsDefault === true) {
            store.setModelDefault(agentId, spec);
            savedAsDefault = true;
          }
        }
        const decorated = decorateChannel(updated);
        sse.emit(id, 'channel_updated', { channel: decorated });
        if (savedAsDefault) {
          const payload = await buildModelsPayload();
          sse.emit('*', 'models_updated', { defaults: payload.defaults, savedDefaults: payload.savedDefaults });
        }
        return sendJson(res, 200, {
          ok: true,
          channel: decorated,
          seatModel: decorated.effectiveModels[agentId],
          savedAsDefault,
        });
      }

      const attachmentPost = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/attachments$/);
      if (method === 'POST' && attachmentPost) {
        const id = attachmentPost[1];
        if (!store.getChannel(id)) return sendJson(res, 404, { error: 'Channel not found' });
        // Base64 inflates ~4/3; allow headroom for JSON framing, then enforce 10 MB on the decoded bytes.
        const body = await readBody(req, Math.ceil(MAX_ATTACHMENT_BYTES * 1.4) + 64 * 1024);
        const attachment = attachmentStore.save(id, body);
        return sendJson(res, 201, { ok: true, attachment });
      }

      const msgMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/messages$/);
      if (method === 'POST' && msgMatch) {
        const id = msgMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });

        const body = await readBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
        if (rawAttachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
          return sendJson(res, 400, { error: `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message` });
        }
        // Every attachment must already exist inside stateDir/attachments/<this channel>/ (throws 400 otherwise).
        const attachments = rawAttachments.map((ref) => attachmentStore.resolveRef(id, ref));
        if (!text && !attachments.length) return sendJson(res, 400, { error: 'Message text is required' });

        const saved = store.appendMessage(id, { who: humanInfo.id, text, attachments });
        sse.emit(id, 'message', saved.message);

        const targets = resolveTargets(ch, body.speak);
        const parallel = dispatchTurns(id, targets, body.parallel);

        return sendJson(res, 201, { message: saved.message, queued: targets, parallel });
      }

      const previewMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/preview$/);
      if (previewMatch && (method === 'GET' || method === 'POST' || method === 'DELETE')) {
        const id = previewMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });

        if (method === 'GET') return sendJson(res, 200, { preview: ch.activePreview || null });

        if (method === 'DELETE') {
          const decorated = decorateChannel(store.clearChannelPreview(id));
          sse.emit(id, 'channel_updated', { channel: decorated });
          return sendJson(res, 200, { ok: true, preview: null, channel: decorated });
        }

        const body = await readBody(req);
        const contenders = body.contenders && typeof body.contenders === 'object' && !Array.isArray(body.contenders) ? body.contenders : null;
        const takeA = contenders?.a && typeof contenders.a === 'object' ? contenders.a : null;
        const takeB = contenders?.b && typeof contenders.b === 'object' ? contenders.b : null;
        const cleanTitle = (t) => (typeof t === 'string' ? t.trim().slice(0, 160) : '');
        const title = cleanTitle(body.title) || cleanTitle(takeA?.title);
        const stagedAt = new Date().toISOString();
        const stagedBy = previewAuthor(body.by, humanInfo.id);
        const rawB = body.contenderBUrl ?? takeB?.url;
        const hasB = typeof rawB === 'string' ? rawB.trim() !== '' : rawB !== undefined && rawB !== null;
        let preview;
        if (body.kind === 'image' && hasB) {
          return sendJson(res, 400, { error: 'A | B contenders are only supported for live web previews' });
        }
        if (body.kind === 'image') {
          const imageUrl = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : '';
          if (!imageUrl.startsWith(`/api/attachments/${id}/`)) {
            return sendJson(res, 400, { error: `imageUrl must be an attachment of this channel (/api/attachments/${id}/...)` });
          }
          // Throws 400 unless the file really exists in stateDir/attachments/<this channel>/.
          const att = attachmentStore.resolveRef(id, { url: imageUrl });
          preview = {
            id: `img-${att.id}`,
            title: title || att.filename || 'Image preview',
            url: att.url,
            proxyUrl: null,
            kind: 'image',
            imageUrl: att.url,
            stagedBy,
            stagedAt,
          };
        } else {
          const check = validatePreviewUrl(body.url ?? takeA?.url);
          if (!check.ok) return sendJson(res, check.status, { error: check.error });
          // Validate Take B before registering anything, so a bad B never half-stages A.
          let checkB = null;
          if (hasB) {
            checkB = validatePreviewUrl(rawB);
            if (!checkB.ok) return sendJson(res, checkB.status, { error: `Contender B: ${checkB.error}` });
            if (checkB.href === check.href) return sendJson(res, 400, { error: 'Contender B must be a different URL than A' });
          }
          const target = previewRegistry.register({ url: check.href, title, channelId: id });
          let contenderB = null;
          if (checkB) {
            const titleB = cleanTitle(body.contenderBTitle) || cleanTitle(takeB?.title);
            const targetB = previewRegistry.register({ url: checkB.href, title: titleB, channelId: id });
            contenderB = {
              id: targetB.id,
              title: titleB || targetB.title,
              url: targetB.url,
              proxyUrl: previewRegistry.proxyUrlFor(targetB),
            };
          }
          preview = {
            id: target.id,
            title: title || target.title,
            url: target.url,
            proxyUrl: previewRegistry.proxyUrlFor(target),
            kind: 'web',
            imageUrl: null,
            stagedBy,
            stagedAt,
            contenderB,
          };
        }
        const staged = store.setChannelPreview(id, preview).activePreview;
        let message = null;
        if (body.announce === true) {
          const saved = store.appendMessage(id, {
            who: previewAuthor(body.by, fallbackAuthor),
            text: formatPreviewCard(staged),
            preview: staged,
          });
          message = saved.message;
        }
        const decorated = decorateChannel(store.getChannel(id));
        sse.emit(id, 'channel_updated', { channel: decorated });
        if (message) sse.emit(id, 'message', message);
        return sendJson(res, 200, { ok: true, preview: staged, channel: decorated, message });
      }

      const marksMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/preview\/marks$/);
      if (method === 'POST' && marksMatch) {
        const id = marksMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });
        // Optional snapshot: same 10 MB decoded cap as attachments, plus headroom for marks JSON.
        const body = await readBody(req, Math.ceil(MAX_ATTACHMENT_BYTES * 1.4) + 512 * 1024);
        // Validate everything before any side effect (no orphan snapshot on bad marks).
        const pinReplies = normalizePinReplies(body.pinReplies);
        const marks = pinReplies.length && (!Array.isArray(body.marks) || !body.marks.length) ? [] : normalizeMarks(body.marks);
        const snapshotInput = parseSnapshot(body.snapshotBase64);
        const viewport = normalizeViewport(body.viewport);
        const active = ch.activePreview;
        const previewTitle = (typeof body.previewTitle === 'string' && body.previewTitle.trim().slice(0, 160)) || active?.title || 'Live preview';
        const rawUrl = (typeof body.previewUrl === 'string' && body.previewUrl.trim().slice(0, 2048)) || active?.url || '';
        const previewUrl = rawUrl ? toUpstreamUrl(rawUrl) : '';
        const stagedPins = active?.preflightPins || [];
        const replyLines = pinReplies.map((r) => {
          const pin = stagedPins.find((p) => (r.id && p.id === r.id) || (r.label && p.label.toLowerCase() === r.label.toLowerCase()));
          return { ...r, label: pin?.label || r.label || 'Pin', note: pin?.note || null };
        });

        const attachments = snapshotInput ? [attachmentStore.save(id, snapshotInput)] : [];
        // 2x Chromium capture for live web previews (unless the client already sent its own snapshot).
        let capture = null;
        let captureWarning = null;
        if (marks.length && !snapshotInput && body.captureCrops !== false && previewCapture !== false && active?.kind === 'web') {
          const shot = await captureForMarks(id, active, marks, { previewUrl, viewport });
          capture = shot.capture;
          attachments.push(...shot.attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE));
          if (shot.warnings.length) captureWarning = shot.warnings.join(' | ');
        }
        const text = formatMarkupText({
          previewTitle,
          previewUrl,
          viewport,
          marks,
          snapshot: snapshotInput ? attachments[0] : null,
          toRoute: toPreviewRoute,
          contenders: active?.contenderB
            ? { a: { title: active.title, url: active.url }, b: { title: active.contenderB.title, url: active.contenderB.url } }
            : null,
          pinReplies: replyLines,
          capture: capture ? { annotated: capture.annotated.length, crops: capture.crops.map((c) => c.num) } : null,
        });
        const markup = { previewTitle, previewUrl, previewId: active?.id || null, viewport, count: marks.length, marks };
        if (capture) markup.capture = capture;
        if (captureWarning) markup.captureWarning = captureWarning;
        if (replyLines.length) markup.pinReplies = replyLines;
        const saved = store.appendMessage(id, { who: humanInfo.id, text, attachments, markup });
        sse.emit(id, 'message', saved.message);

        let previewChanged = false;
        if (capture && (capture.beforeSnapshotUrl || capture.beforeSnapshotUrlB || capture.annotated.length)) {
          const patch = {};
          for (const a of capture.annotated) patch[a.contender === 'B' ? 'annotatedSnapshotUrlB' : 'annotatedSnapshotUrl'] = a.url;
          if (capture.beforeSnapshotUrl) patch.beforeSnapshotUrl = capture.beforeSnapshotUrl;
          if (capture.beforeSnapshotUrlB) patch.beforeSnapshotUrlB = capture.beforeSnapshotUrlB;
          previewChanged = Boolean(store.setPreviewSnapshots(id, patch)?.preview) || previewChanged;
        }
        if (pinReplies.length && active) {
          const answered = store.answerPreviewPins(id, pinReplies);
          if (answered?.result?.length) {
            previewChanged = true;
            sse.emit(id, 'preview_pins_updated', { channelId: id, pins: answered.preview.preflightPins, answered: answered.result, by: humanInfo.id });
          }
        }

        const targets = resolveTargets(ch, body.speak);
        let livingMarks = active?.livingMarks || [];
        if (targets.length && marks.length && active) {
          const started = store.startLivingMarks(id, { marks: livingMarkSeeds(marks), agents: targets, messageId: saved.message.id });
          if (started?.preview) {
            previewChanged = true;
            livingMarks = started.preview.livingMarks;
            sse.emit(id, 'preview_marks_status', {
              channelId: id,
              status: 'working',
              agents: targets,
              livingMarks,
              messageId: saved.message.id,
              revision: started.preview.revision,
            });
          }
        }
        const latest = store.getChannel(id);
        if (previewChanged) sse.emit(id, 'channel_updated', { channel: decorateChannel(latest) });

        const parallel = targets.length && marks.length && active
          ? dispatchTrackedTurns(id, targets, body.parallel, saved.message.id)
          : dispatchTurns(id, targets, body.parallel);
        return sendJson(res, 201, {
          ok: true,
          message: saved.message,
          attachment: attachments[0] || null,
          queued: targets,
          parallel,
          capture,
          captureWarning,
          livingMarks,
          preview: latest.activePreview || null,
        });
      }

      if (method === 'DELETE' && marksMatch) {
        const id = marksMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });
        const markId = (parsed.searchParams.get('id') || '').trim().slice(0, 64) || null;
        const rawStatus = (parsed.searchParams.get('status') || '').trim().toLowerCase();
        const status = rawStatus === 'resolved' || rawStatus === 'open' ? rawStatus : null;
        const out = store.clearLivingMarks(id, { markId, status });
        if (!out) return sendJson(res, 200, { ok: true, removed: 0, livingMarks: [] });
        const decorated = decorateChannel(out.channel);
        sse.emit(id, 'preview_marks_status', {
          channelId: id,
          status: out.preview.workingAgents?.length ? 'working' : 'cleared',
          agents: out.preview.workingAgents || [],
          livingMarks: out.preview.livingMarks,
          messageId: out.preview.livingMarksMessageId,
          revision: out.preview.revision,
        });
        sse.emit(id, 'channel_updated', { channel: decorated });
        return sendJson(res, 200, {
          ok: true,
          removed: out.result || 0,
          livingMarks: out.preview.livingMarks,
          preview: out.preview,
        });
      }

      const pinsMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/preview\/pins$/);
      if (pinsMatch && (method === 'POST' || method === 'DELETE' || method === 'GET')) {
        const id = pinsMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });
        if (method === 'GET') return sendJson(res, 200, { pins: ch.activePreview?.preflightPins || [] });
        let out;
        let by;
        if (method === 'POST') {
          const body = await readBody(req);
          if (!Array.isArray(body.pins) || !body.pins.length) return sendJson(res, 400, { error: 'pins must be a non-empty array' });
          by = previewAuthor(body.by, fallbackAuthor);
          out = store.addPreviewPins(id, body.pins, { replace: body.replace === true, by });
        } else {
          by = previewAuthor(parsed.searchParams.get('by'), humanInfo.id);
          const pinId = (parsed.searchParams.get('id') || '').trim().slice(0, 64) || null;
          out = store.removePreviewPins(id, { pinId });
        }
        const pins = out.preview.preflightPins;
        const decorated = decorateChannel(out.channel);
        sse.emit(id, 'preview_pins_updated', {
          channelId: id,
          pins,
          by,
          ...(method === 'POST' ? { added: out.result } : { removed: out.result }),
        });
        sse.emit(id, 'channel_updated', { channel: decorated });
        return sendJson(res, method === 'POST' ? 201 : 200, {
          ok: true,
          pins,
          ...(method === 'POST' ? { added: out.result } : { removed: out.result }),
          preview: out.preview,
        });
      }

      const reloadMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/preview\/reload$/);
      if (method === 'POST' && reloadMatch) {
        const id = reloadMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });
        const body = await readBody(req);
        if (body.resolvedMarks !== undefined && body.resolvedMarks !== null && !Array.isArray(body.resolvedMarks)) {
          return sendJson(res, 400, { error: 'resolvedMarks must be an array of { num, reply }' });
        }
        const by = previewAuthor(body.by, ch.activePreview?.workingAgents?.[0] || fallbackAuthor);
        const summary = typeof body.summary === 'string' ? body.summary : '';
        const out = store.reloadPreview(id, { summary, resolvedMarks: body.resolvedMarks, by });
        emitPreviewReloaded(id, out.preview, { by, auto: false, resolved: out.result.resolved, summary: out.preview.lastReloadSummary });
        const decorated = decorateChannel(out.channel);
        sse.emit(id, 'channel_updated', { channel: decorated });
        return sendJson(res, 200, {
          ok: true,
          revision: out.result.revision,
          resolved: out.result.resolved,
          livingMarks: out.preview.livingMarks,
          preview: out.preview,
          channel: decorated,
        });
      }

      const speakMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/(speak|tap)$/);
      if (method === 'POST' && speakMatch) {
        const id = speakMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });

        const body = await readBody(req);
        const requested = Array.isArray(body.agents) ? body.agents : body.speak;
        const targets = Array.isArray(requested) ? resolveTargets(ch, requested) : [];
        if (!targets.length) {
          return sendJson(res, 400, { error: 'At least one enabled member is required in speak' });
        }
        const parallel = dispatchTurns(id, targets, body.parallel);
        return sendJson(res, 200, { ok: true, queued: targets, parallel });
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

      const nextDoorMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/next-door$/);
      if (nextDoorMatch) {
        const id = nextDoorMatch[1];
        if (!store.getChannel(id)) return sendJson(res, 404, { error: 'Channel not found' });
        if (method === 'POST') {
          const body = await readBody(req);
          const updated = store.setNextDoor(id, body);
          sse.emit(id, 'channel_updated', { channel: updated });
          return sendJson(res, 200, updated);
        }
        if (method === 'DELETE') {
          const updated = store.clearNextDoor(id);
          sse.emit(id, 'channel_updated', { channel: updated });
          return sendJson(res, 200, updated);
        }
      }

      const closeMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/close$/);
      if (method === 'POST' && closeMatch) {
        const id = closeMatch[1];
        const ch = store.getChannel(id);
        if (!ch) return sendJson(res, 404, { error: 'Channel not found' });
        if (ch.kind !== 'room') return sendJson(res, 400, { error: 'Only group rooms can be closed' });
        if (ch.closing) return sendJson(res, 409, { error: 'Room is already closing' });
        const orderedMembers = orderCloseMembers(ch.members, agents, chairId);
        turnManager.closeRoom(id).catch(() => {});
        return sendJson(res, 202, { ok: true, closing: true, members: orderedMembers });
      }

      const stopMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/stop$/);
      if (method === 'POST' && stopMatch) {
        const id = stopMatch[1];
        if (!store.getChannel(id)) return sendJson(res, 404, { error: 'Channel not found' });
        const body = await readBody(req);
        const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null;
        if (agentId && !agents[agentId]) return sendJson(res, 400, { error: `Unknown agent: ${agentId}` });
        const result = turnManager.stop(id, { agentId });
        return sendJson(res, 200, { ok: true, ...result });
      }

      const clearQueueMatch = pathname.match(/^\/api\/channels\/(c-[a-z0-9-]+)\/queue\/clear$/);
      if (method === 'POST' && clearQueueMatch) {
        const id = clearQueueMatch[1];
        if (!store.getChannel(id)) return sendJson(res, 404, { error: 'Channel not found' });
        const body = await readBody(req);
        const token = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : null;
        const result = turnManager.clearQueue(id, { token });
        return sendJson(res, 200, { ok: true, ...result });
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

        const authorName = srcMsg.who === humanInfo.id ? humanInfo.name : (agents[srcMsg.who]?.name || srcMsg.who);
        const sourceLabel = srcCh.kind === 'room' ? `#${srcCh.name}` : `DM: ${srcCh.name}`;
        const text = formatQuoteBlock(`Quoted from ${authorName} (${sourceLabel}):`, srcMsg.text, body.note);
        const saved = store.appendMessage(id, {
          who: humanInfo.id,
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
        const parallel = dispatchTurns(id, targets, body.parallel);
        return sendJson(res, 201, { ok: true, targetChannelId: id, message: saved.message, queued: targets, parallel });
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
          who: humanInfo.id,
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
        const parallel = dispatchTurns(id, targets, body.parallel);
        return sendJson(res, 201, { ok: true, targetChannelId: id, message: saved.message, queued: targets, parallel });
      }

      if (method === 'GET' && pathname === '/api/cockpit') {
        const snapshot = await cockpit.getSnapshot();
        return sendJson(res, 200, snapshot);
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
    const closed = new Promise((resolve) => server.close(() => resolve()));
    // Long-lived proxied preview streams (SSE/long-poll) would otherwise hold close() open forever.
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    return closed;
  }

  return { server, store, sse, turnManager, modelCatalog, attachmentStore, previewRegistry, start, close };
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
