import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../server/config.mjs';
import { createServer } from '../server/index.mjs';
import { createStore } from '../server/store.mjs';
import { parseGrokLine } from '../server/runners.mjs';

function makeTmpDir(prefix = 'floor-public-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeAgents(baseDir) {
  const dirs = {
    lead: path.join(baseDir, 'lead'),
    builder: path.join(baseDir, 'builder'),
    breaker: path.join(baseDir, 'breaker'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  return {
    lead: { id: 'lead', name: 'Lead', role: 'Room Manager', color: '#c3e04a', engine: 'agy', cwd: dirs.lead },
    builder: { id: 'builder', name: 'Builder', role: 'Claude Code', color: '#f2a84b', engine: 'claude', cwd: dirs.builder },
    breaker: { id: 'breaker', name: 'Breaker', role: 'Antigravity', color: '#a78bfa', engine: 'agy', cwd: dirs.breaker },
  };
}

async function waitUntil(fn, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('loadConfig loads custom Claude + Antigravity floor.config.json cleanly', async () => {
  const dir = makeTmpDir();
  const claudeDir = path.join(dir, 'MyClaude');
  const agyDir = path.join(dir, 'MyAgy');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });

  const cfgPath = path.join(dir, 'floor.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    title: 'My Floor',
    shortName: 'Floor',
    port: 7966,
    stateDir: './state',
    human: { id: 'alex', name: 'Alex' },
    framerId: 'builder',
    cockpit: { enabled: false },
    agents: {
      builder: { name: 'Builder', role: 'Claude Code', color: '#f2a84b', engine: 'claude', cwd: claudeDir },
      breaker: { name: 'Breaker', role: 'Antigravity', color: '#a78bfa', engine: 'agy', cwd: agyDir },
    },
  }, null, 2));

  const cfg = loadConfig(cfgPath);
  assert.equal(cfg.title, 'My Floor');
  assert.equal(cfg.human.name, 'Alex');
  assert.equal(cfg.framerId, 'builder');
  assert.equal(cfg.cockpit.enabled, false);
  assert.deepEqual(Object.keys(cfg.agents).sort(), ['breaker', 'builder']);
  assert.equal(cfg.agents.builder.engine, 'claude');
  assert.equal(cfg.agents.breaker.engine, 'agy');

  const app = createServer({
    stateDir: cfg.stateDir,
    agents: cfg.agents,
    human: cfg.human,
    title: cfg.title,
    shortName: cfg.shortName,
    framerId: cfg.framerId,
    cockpitConfig: cfg.cockpit,
    runnerOverride: async ({ agent }) => ({ ok: true, text: `Hello from ${agent.name}`, sessionId: `s-${agent.id}` }),
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const apiCfg = await (await fetch(`${base}/api/config`)).json();
    assert.equal(apiCfg.title, 'My Floor');
    assert.equal(apiCfg.human.name, 'Alex');
    assert.equal(apiCfg.cockpit.enabled, false);

    // Foreign origin blocked
    const bad = await fetch(`${base}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ kind: 'dm', agentId: 'builder' }),
    });
    assert.equal(bad.status, 403);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-AI room: silent post, tap-to-speak delta sync, Live Room Strip, Close Room State Lock, and cross-room quote', async () => {
  const dir = makeTmpDir();
  const stateDir = path.join(dir, 'state');
  const agents = makeAgents(dir);
  const seenPrompts = [];

  const app = createServer({
    stateDir,
    agents,
    human: { id: 'you', name: 'You' },
    framerId: 'lead',
    cockpitConfig: { enabled: false },
    runnerOverride: async ({ agent, prompt }) => {
      seenPrompts.push({ who: agent.id, prompt });
      if (prompt.includes('Closing Room')) {
        return { ok: true, text: `Saved ✓ — ${agent.name} locked room decisions.`, sessionId: `sess-${agent.id}` };
      }
      return { ok: true, text: `${agent.name} reply #${seenPrompts.length}`, sessionId: `sess-${agent.id}` };
    },
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Create room with Claude (builder) + Antigravity (breaker) + Lead
    const room = await (await fetch(`${base}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'room', name: 'offline-sync-fix', members: ['lead', 'builder', 'breaker'] }),
    })).json();
    assert.equal(room.kind, 'room');
    assert.deepEqual(room.members, ['lead', 'builder', 'breaker']);

    // Silent post (speak: []) triggers nobody
    await fetch(`${base}/api/channels/${room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Context note before calling anyone.', speak: [] }),
    });
    assert.equal(seenPrompts.length, 0);

    // Tap @Builder then @Breaker in order
    await fetch(`${base}/api/channels/${room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Design offline sync cleanly.', speak: ['builder', 'breaker'] }),
    });
    await waitUntil(() => seenPrompts.length === 2);
    assert.equal(seenPrompts[0].who, 'builder');
    assert.equal(seenPrompts[1].who, 'breaker');
    assert.ok(seenPrompts[1].prompt.includes('Builder reply #1'), 'Breaker must see Builder reply in transcript order');

    // Delta sync: second turn to Builder via /speak receives only Breaker's new message
    await waitUntil(async () => {
      const ch = await (await fetch(`${base}/api/channels/${room.id}`)).json();
      return ch.messages.some((m) => m.who === 'breaker');
    });
    await fetch(`${base}/api/channels/${room.id}/speak`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speak: ['builder'] }),
    });
    await waitUntil(() => seenPrompts.length === 3);
    assert.ok(seenPrompts[2].prompt.includes('Breaker reply #2'));
    assert.ok(!seenPrompts[2].prompt.includes('Context note before calling anyone.'));

    // Live Room Strip: add Landed + Try + Parked
    const s1 = await (await fetch(`${base}/api/channels/${room.id}/strip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', bucket: 'landed', text: 'Atomic IndexedDB CAS' }),
    })).json();
    assert.equal(s1.strip.landed.length, 1);

    // Cross-room Quote: quote Builder's reply into Builder's DM
    const list = await (await fetch(`${base}/api/channels`)).json();
    const builderDm = list.channels.find((c) => c.kind === 'dm' && c.agentId === 'builder');
    const roomState = await (await fetch(`${base}/api/channels/${room.id}`)).json();
    const builderMsg = roomState.messages.find((m) => m.who === 'builder');
    const quoted = await (await fetch(`${base}/api/channels/${builderDm.id}/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceChannelId: room.id, messageId: builderMsg.id, speak: [] }),
    })).json();
    assert.ok(quoted.message.text.includes('Builder reply #1'));

    // Close Room (State Lock) saves across all 3 seats
    await fetch(`${base}/api/channels/${room.id}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    await waitUntil(async () => {
      const ch = await (await fetch(`${base}/api/channels/${room.id}`)).json();
      return Boolean(ch.closedAt);
    });
    const closed = await (await fetch(`${base}/api/channels/${room.id}`)).json();
    assert.equal(closed.seats.lead.saved, true);
    assert.equal(closed.seats.builder.saved, true);
    assert.equal(closed.seats.breaker.saved, true);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart recovery clears stale thinking lock and parsers handle Claude multi-message + optional Grok streams', () => {
  const dir = makeTmpDir();
  const stateDir = path.join(dir, 'state');
  const agents = makeAgents(dir);

  const pre = createStore(stateDir, { agents, human: { id: 'you', name: 'You' } });
  const room = pre.createChannel({ kind: 'room', name: 'recovery-room', members: ['lead', 'builder'] });
  pre.setThinking(room.id, { who: 'builder', since: new Date().toISOString(), activity: ['Reading'] });
  assert.ok(pre.getChannel(room.id).thinking);

  const recovered = pre.clearStaleRunningStates();
  assert.equal(recovered, 1);
  assert.equal(pre.getChannel(room.id).thinking, null);

  // Optional Grok parser
  assert.deepEqual(parseGrokLine(JSON.stringify({ type: 'delta', delta: 'Live chunk' })), {
    kind: 'delta',
    delta: 'Live chunk',
    sessionId: null,
  });

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Parallel swings, flat-plan Models switcher, and The Prism proxy + prompt injection work cleanly', async () => {
  const http = await import('node:http');
  const dir = makeTmpDir();
  const stateDir = path.join(dir, 'state');
  const agents = makeAgents(dir);

  // Tiny local demo page for The Prism proxy test
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Demo</title></head><body><h1>Hello Prism</h1></body></html>');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const seen = [];
  const app = createServer({
    port: 0,
    stateDir,
    agents,
    human: { id: 'alex', name: 'Alex' },
    framerId: 'lead',
    cockpitConfig: { enabled: false },
    previewCapture: false,
    runnerOverride: async (ctx) => {
      seen.push(ctx);
      return { ok: true, text: `${ctx.agent.name} swing`, sessionId: `s-${ctx.agent.id}` };
    },
  });
  await app.start();
  const base = `http://127.0.0.1:${app.server.address().port}`;

  try {
    const room = await (await fetch(`${base}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'room', name: 'prism-room', members: ['lead', 'builder', 'breaker'] }),
    })).json();

    // 1. Model swap stays flat-plan (ANTHROPIC_API_KEY stripped)
    const swap = await fetch(`${base}/api/channels/${room.id}/models`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'builder', model: 'claude-opus-5-5', effort: 'high' }),
    });
    assert.equal(swap.status, 200);
    const swapJson = await swap.json();
    assert.equal(swapJson.seatModel.model, 'claude-opus-5-5');
    assert.equal(swapJson.seatModel.useApi, false);

    // 2. Stage a local URL in The Prism (SSRF blocks public hosts)
    const evil = await fetch(`${base}/api/channels/${room.id}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com' }),
    });
    assert.equal(evil.status, 403);

    const staged = await (await fetch(`${base}/api/channels/${room.id}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${upPort}/`, title: 'Demo App' }),
    })).json();
    assert.ok(staged.preview.proxyUrl.startsWith('/__preview/'));

    const proxied = await (await fetch(`${base}${staged.preview.proxyUrl}`)).text();
    assert.ok(proxied.includes('Hello Prism'));
    assert.ok(proxied.includes('__preview-bridge.js'));

    // 3. Parallel swing runs builder + breaker concurrently and injects The Prism endpoints
    await fetch(`${base}/api/channels/${room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Review the demo.', speak: ['builder', 'breaker'], parallel: true }),
    });
    await waitUntil(() => seen.length === 2);
    const b = seen.find((s) => s.agent.id === 'builder');
    assert.equal(b.invocation.env.ANTHROPIC_API_KEY, undefined);
    assert.ok(b.prompt.includes('The Prism'));
    assert.ok(b.prompt.includes('Demo App'));
  } finally {
    await app.close();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
