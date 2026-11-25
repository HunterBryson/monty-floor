import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, REPO_ROOT } from '../server/config.mjs';
import { parseGrokLine } from '../server/runners.mjs';

const args = process.argv.slice(2);
const runLive = args.includes('--live');
const cfgIdx = args.indexOf('--config');
const explicitConfig = cfgIdx >= 0 ? args[cfgIdx + 1] : (process.env.FLOOR_CONFIG || '');

const ok = (msg) => console.log(`  [OK]   ${msg}`);
const warn = (msg) => console.log(`  [WARN] ${msg}`);
const fail = (msg) => console.log(`  [FAIL] ${msg}`);

let failures = 0;

console.log('\n=== Floor Setup Check ===\n');

// 1. Node version
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor >= 20) {
  ok(`Node.js v${process.versions.node} (20+ required)`);
} else {
  fail(`Node.js v${process.versions.node} is too old — install Node 20+`);
  failures++;
}

// 2. Config file
const targetConfigPath = explicitConfig
  ? path.resolve(explicitConfig)
  : path.join(REPO_ROOT, 'floor.config.json');

if (!fs.existsSync(targetConfigPath)) {
  fail(`Missing config file: ${targetConfigPath}`);
  console.log('         Copy floor.config.example.json to floor.config.json first.\n');
  process.exit(1);
}

let cfg;
try {
  cfg = loadConfig(targetConfigPath);
  ok(`Loaded ${targetConfigPath} ("${cfg.title}", human: ${cfg.human.name}, port: ${cfg.port})`);
} catch (err) {
  fail(`Invalid JSON in ${targetConfigPath}: ${err.message}`);
  process.exit(1);
}

const enabledAgents = Object.values(cfg.agents).filter((a) => !a.disabled);
if (!enabledAgents.length) {
  fail('No enabled agents configured in floor.config.json');
  failures++;
}

// 3. Check CLI binaries needed by configured agents
const engines = new Set(enabledAgents.map((a) => a.engine));

function needsShell(bin) {
  return !/[\\/]/.test(bin) || (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin));
}

function checkBin(label, bin, versionArgs = ['--version']) {
  const useShell = needsShell(bin);
  const res = spawnSync(bin, versionArgs, {
    encoding: 'utf8',
    shell: useShell,
    windowsHide: true,
    timeout: 15000,
  });
  if (res.error || res.status !== 0) {
    fail(`${label} CLI not found or failed (${bin}): ${(res.stderr || res.error?.message || `exit ${res.status}`).trim()}`);
    failures++;
    return false;
  }
  const line = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || 'found';
  ok(`${label} CLI ready (${bin}): ${line}`);
  return true;
}

let claudeOk = false;
let grokOk = false;
let agyOk = false;

if (engines.has('claude')) {
  claudeOk = checkBin('Claude Code', cfg.claudeBin);
}
if (engines.has('grok')) {
  grokOk = checkBin('Grok Build', cfg.grokBin);
  if (grokOk) {
    const useShell = needsShell(cfg.grokBin);
    const insp = spawnSync(cfg.grokBin, ['inspect'], {
      encoding: 'utf8',
      shell: useShell,
      windowsHide: true,
      timeout: 15000,
    });
    const out = `${insp.stdout || ''}\n${insp.stderr || ''}`.trim();
    if (insp.status === 0 && !/not logged in|unauthenticated|login required/i.test(out)) {
      ok('Grok Build auth check passed (`grok inspect`)');
    } else {
      warn(`Grok Build may not be signed in yet. Run \`grok login\` to sign in. (${out.split(/\r?\n/)[0] || 'no details'})`);
    }
  }
}
if (engines.has('agy')) {
  agyOk = checkBin('Antigravity', cfg.agyBin);
}

// 4. Check every agent's home folder & full-presence identity files
console.log('\n--- Agent Seats ---');
const PRESENCE_FILES = {
  claude: ['CLAUDE.md', 'AGENTS.md'],
  grok: ['AGENTS.md', 'GROK.md', 'CLAUDE.md'],
  agy: ['GEMINI.md', 'AGENTS.md'],
};

for (const agent of enabledAgents) {
  if (!agent.cwd || !fs.existsSync(agent.cwd)) {
    fail(`${agent.name} (${agent.engine}): folder does not exist -> ${agent.cwd}`);
    failures++;
    continue;
  }
  const expected = PRESENCE_FILES[agent.engine] || ['AGENTS.md'];
  const found = expected.filter((f) => fs.existsSync(path.join(agent.cwd, f)));
  if (found.length) {
    ok(`${agent.name} (${agent.engine}): folder exists (${agent.cwd}) · identity loaded via ${found.join(', ')}`);
  } else {
    warn(`${agent.name} (${agent.engine}): folder exists (${agent.cwd}), but no ${expected.join(' / ')} found yet. Add one so this agent wakes up with its full persona & memory!`);
  }
  if (agent.avatar && !fs.existsSync(agent.avatar)) {
    warn(`${agent.name}: avatar path not found (${agent.avatar}) — will use clean colored initial badge instead`);
  }
}

// 5. Optional live 1-turn check per seat
if (runLive) {
  console.log('\n--- Live Turn Verification (--live) ---');
  const testPrompt = 'Setup check from the Floor. Reply with one short sentence confirming who you are and that your folder/persona loaded.';

  for (const agent of enabledAgents) {
    if (!fs.existsSync(agent.cwd)) continue;
    const t0 = Date.now();
    if (agent.engine === 'claude' && claudeOk) {
      const res = spawnSync(cfg.claudeBin, [
        '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions',
        ...(agent.model ? ['--model', agent.model] : []),
      ], {
        cwd: agent.cwd,
        input: testPrompt,
        encoding: 'utf8',
        shell: true,
        windowsHide: true,
        timeout: 90000,
      });
      const lines = (res.stdout || '').split(/\r?\n/).filter(Boolean);
      let reply = '';
      for (const line of lines) {
        try {
          const j = JSON.parse(line);
          if (j.type === 'result' && j.result) reply = String(j.result).trim();
        } catch {}
      }
      if (res.status === 0 && reply) {
        ok(`${agent.name} (claude) replied in ${((Date.now() - t0) / 1000).toFixed(1)}s: "${reply.slice(0, 120)}"`);
      } else {
        fail(`${agent.name} (claude) live test failed (exit ${res.status}): ${(res.stderr || res.stdout || '').trim().slice(0, 200)}`);
        failures++;
      }
    } else if (agent.engine === 'grok' && grokOk) {
      const format = agent.outputFormat === 'plain' ? 'plain' : 'streaming-json';
      const useShell = needsShell(cfg.grokBin);
      const res = spawnSync(cfg.grokBin, [
        '--no-auto-update', '-p', '--output-format', format,
        ...(agent.alwaysApprove === false ? [] : ['--always-approve']),
        ...(agent.model ? ['--model', agent.model] : []),
      ], {
        cwd: agent.cwd,
        input: testPrompt,
        encoding: 'utf8',
        shell: useShell,
        windowsHide: true,
        timeout: 90000,
      });

      const rawLines = (res.stdout || '').split(/\r?\n/).filter(Boolean);
      let streamed = '';
      let finalText = '';
      if (format === 'plain') {
        streamed = rawLines.join('\n');
      } else {
        for (const l of rawLines) {
          const p = parseGrokLine(l);
          if (p.kind === 'delta') streamed += p.delta;
          else if (p.kind === 'plain') streamed += (streamed ? '\n' : '') + p.text;
          else if (p.kind === 'message') streamed += (streamed ? '\n\n' : '') + p.text;
          else if (p.kind === 'result' && p.text) finalText = p.text;
        }
      }
      const reply = (finalText || streamed).trim();
      if (res.status === 0 && reply) {
        ok(`${agent.name} (grok · ${format}) replied in ${((Date.now() - t0) / 1000).toFixed(1)}s: "${reply.slice(0, 120)}"`);
      } else {
        fail(`${agent.name} (grok) live test failed (exit ${res.status}).`);
        console.log('         stderr:', (res.stderr || '').trim().slice(0, 240));
        console.log('         stdout sample:', (res.stdout || '').trim().slice(0, 240));
        console.log('         Tip: If stdout had plain text or a new JSON format, try setting "outputFormat": "plain" on that agent in floor.config.json.');
        failures++;
      }
    } else if (agent.engine === 'agy' && agyOk) {
      const res = spawnSync(cfg.agyBin, [
        '-p', testPrompt, '--output-format', 'stream-json', '--dangerously-skip-permissions',
        ...(agent.model ? ['--model', agent.model] : []),
      ], {
        cwd: agent.cwd,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 90000,
      });
      let reply = '';
      for (const l of (res.stdout || '').split(/\r?\n/).filter(Boolean)) {
        try {
          const j = JSON.parse(l);
          if (j.event === 'result' && j.result?.response) reply = String(j.result.response).trim();
        } catch {}
      }
      if (res.status === 0 && reply) {
        ok(`${agent.name} (agy) replied in ${((Date.now() - t0) / 1000).toFixed(1)}s: "${reply.slice(0, 120)}"`);
      } else {
        fail(`${agent.name} (agy) live test failed (exit ${res.status}): ${(res.stderr || '').trim().slice(0, 200)}`);
        failures++;
      }
    }
  }
}

console.log('');
if (failures === 0) {
  console.log('All checks passed! Run `npm start` (or `powershell -File scripts\\floor-restart.ps1`) and open http://127.0.0.1:' + cfg.port + '\n');
  process.exit(0);
} else {
  console.log(`${failures} check(s) failed. Fix the items marked [FAIL] above and re-run.\n`);
  process.exit(1);
}
