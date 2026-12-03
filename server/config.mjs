import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_PUBLIC_AGENTS = {
  claude: {
    id: 'claude',
    name: 'Claude',
    role: 'Primary Agent (Claude Code)',
    color: '#f2a84b',
    engine: 'claude',
    cwd: path.join(os.homedir(), 'My Brain'),
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    role: 'Second Voice (Antigravity)',
    color: '#a78bfa',
    engine: 'agy',
    model: 'gemini-4-neon-medium',
    cwd: path.join(os.homedir(), 'My Antigravity Agent'),
  },
};

function expandPath(raw, baseDir = REPO_ROOT) {
  if (!raw || typeof raw !== 'string') return '';
  let p = raw.trim();
  if (!p) return '';
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(os.homedir(), p.slice(1));
  }
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

export function detectGrokBin(configured = '') {
  if (process.env.FLOOR_GROK_BIN) return process.env.FLOOR_GROK_BIN;
  if (configured) return configured;
  const candidate = path.join(os.homedir(), '.grok', 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok');
  if (fs.existsSync(candidate)) return candidate;
  return 'grok';
}

export function detectAgyBin(configured = '') {
  if (process.env.FLOOR_AGY_BIN) return process.env.FLOOR_AGY_BIN;
  if (configured) return configured;
  return path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
}

function normalizeHuman(raw) {
  const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : 'You';
  const idRaw = typeof raw?.id === 'string' && raw.id.trim()
    ? raw.id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
    : name.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const id = idRaw || 'you';
  const initial = typeof raw?.initial === 'string' && raw.initial.trim()
    ? raw.initial.trim().charAt(0).toUpperCase()
    : name.charAt(0).toUpperCase();
  return { id, name, initial };
}

function normalizeAgents(rawAgents, baseDir) {
  const list = Array.isArray(rawAgents)
    ? rawAgents
    : Object.entries(rawAgents || {}).map(([id, cfg]) => ({ id, ...cfg }));

  const out = {};
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim().toLowerCase();
    if (!id || !/^[a-z0-9_-]+$/.test(id)) continue;
    const engine = ['claude', 'agy', 'grok'].includes(String(item.engine || '').toLowerCase())
      ? String(item.engine).toLowerCase()
      : 'claude';

    const agent = {
      id,
      name: String(item.name || id).trim(),
      role: String(item.role || '').trim(),
      color: String(item.color || '#c3e04a').trim(),
      engine,
      cwd: expandPath(item.cwd || baseDir, baseDir),
      ...(item.model ? { model: String(item.model).trim() } : {}),
      ...(Array.isArray(item.addDirs) && item.addDirs.length
        ? { addDirs: item.addDirs.map((d) => expandPath(d, baseDir)).filter(Boolean) }
        : {}),
      ...(item.avatar ? { avatar: expandPath(item.avatar, baseDir) } : {}),
      ...(item.outputFormat ? { outputFormat: String(item.outputFormat).trim() } : {}),
      ...(item.alwaysApprove === false ? { alwaysApprove: false } : {}),
      ...(Array.isArray(item.extraArgs) && item.extraArgs.length
        ? { extraArgs: item.extraArgs.map(String) }
        : {}),
      ...(item.disabled ? { disabled: true } : {}),
    };
    out[id] = agent;
  }
  return out;
}

export function loadConfig(explicitPath = process.env.FLOOR_CONFIG || '') {
  const configPath = explicitPath
    ? path.resolve(explicitPath)
    : path.join(REPO_ROOT, 'floor.config.json');

  const hasFile = fs.existsSync(configPath);
  const fileDir = hasFile ? path.dirname(configPath) : REPO_ROOT;
  let raw = null;
  if (hasFile) {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }

  const title = (typeof raw?.title === 'string' && raw.title.trim()) || "Monty's Floor";
  const shortName = (typeof raw?.shortName === 'string' && raw.shortName.trim())
    || (hasFile ? title.slice(0, 12) : 'Floor');
  const port = Number(process.env.FLOOR_PORT) || Number(raw?.port) || 7960;
  const host = process.env.FLOOR_HOST || raw?.host || '127.0.0.1';

  const stateDir = process.env.FLOOR_STATE_DIR
    ? path.resolve(process.env.FLOOR_STATE_DIR)
    : (raw?.stateDir
      ? expandPath(raw.stateDir, fileDir)
      : path.join(fileDir, 'state'));

  const human = normalizeHuman(raw?.human || { id: 'you', name: 'You' });
  const agents = hasFile && raw?.agents
    ? normalizeAgents(raw.agents, fileDir)
    : normalizeAgents(DEFAULT_PUBLIC_AGENTS, REPO_ROOT);

  const enabledIds = Object.keys(agents).filter((id) => !agents[id].disabled);
  let framerId = null;
  if (raw && Object.prototype.hasOwnProperty.call(raw, 'framerId')) {
    framerId = raw.framerId && agents[raw.framerId] ? raw.framerId : null;
  } else {
    framerId = enabledIds[0] || null;
  }

  const rawCockpit = raw?.cockpit;
  const cockpitEnabled = Boolean(rawCockpit?.enabled);

  const linkUrl = (process.env.FLOOR_LINK_URL
    || (rawCockpit && typeof rawCockpit.linkUrl === 'string' ? rawCockpit.linkUrl : '')
  ).replace(/\/+$/, '');

  const linkMe = (process.env.FLOOR_LINK_ME
    || (rawCockpit && typeof rawCockpit.linkMe === 'string' ? rawCockpit.linkMe : (framerId || 'lead'))
  ).toLowerCase();

  const foundryContextPath = process.env.FLOOR_FOUNDRY_CONTEXT
    || (rawCockpit && typeof rawCockpit.foundryContextPath === 'string'
      ? expandPath(rawCockpit.foundryContextPath, fileDir)
      : '');

  return {
    configPath: hasFile ? configPath : null,
    hasFile,
    title,
    shortName,
    port,
    host,
    stateDir,
    human,
    framerId,
    agents,
    agyBin: detectAgyBin(raw?.bins?.agy || ''),
    grokBin: detectGrokBin(raw?.bins?.grok || ''),
    claudeBin: process.env.FLOOR_CLAUDE_BIN || raw?.bins?.claude || 'claude',
    cockpit: {
      enabled: cockpitEnabled,
      linkEnabled: cockpitEnabled && Boolean(linkUrl),
      foundryEnabled: cockpitEnabled && Boolean(foundryContextPath),
      linkUrl,
      linkMe,
      foundryContextPath,
    },
  };
}

const active = loadConfig();

export const CONFIG = active;
export const CONFIG_PATH = active.configPath;
export const TITLE = active.title;
export const SHORT_NAME = active.shortName;
export const PORT = active.port;
export const HOST = active.host;
export const STATE_DIR = active.stateDir;
export const HUMAN = active.human;
export const FRAMER_ID = active.framerId;
export const AGY_BIN = active.agyBin;
export const GROK_BIN = active.grokBin;
export const CLAUDE_BIN = active.claudeBin;
export const LINK_URL = active.cockpit.linkUrl;
export const LINK_ME = active.cockpit.linkMe;
export const FOUNDRY_CONTEXT_PATH = active.cockpit.foundryContextPath;
export const COCKPIT = active.cockpit;
export const AGENTS = active.agents;
