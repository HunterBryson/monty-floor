import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { atomicWriteJson, readJsonFile } from './fsutil.mjs';

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_EFFORTS = [...EFFORT_LEVELS];
export const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const FAILED_FETCH_TTL_MS = 60 * 1000;
const EFFORT_RE = /^(.+)-(low|medium|high|xhigh|max)$/;
const ORCHESTRATOR_RE = /^gemini-pro-orchestrator(?:-([a-z0-9.]+))?$/;

const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };

// Claude Code seats (all run strictly on the user's flat Claude subscription).
export const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: [...CLAUDE_EFFORTS] },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: [...CLAUDE_EFFORTS] },
  { id: 'fable', label: 'Fable', efforts: [...CLAUDE_EFFORTS] },
];
const CLAUDE_MODEL_MAP = new Map(CLAUDE_MODELS.map((m) => [m.id, m]));
export const DEFAULT_CLAUDE_SPEC = Object.freeze({ model: 'claude-opus-5-5', effort: 'medium', useApi: false });

export function isApiEligibleClaudeModel(modelId) {
  return Boolean(CLAUDE_MODEL_MAP.get(modelId)?.apiEligible);
}

// Mirrors live `agy.exe models` output (Nov 2026) so the picker still works if agy is offline.
export const FALLBACK_AGY_MODELS = [
  ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
  ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
  ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
  ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
  ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
  ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
  ['gemini-4-argon-low', 'Gemini 4 Argon (Low)'],
  ['gemini-4-argon-medium', 'Gemini 4 Argon (Medium)'],
  ['gemini-4-argon-high', 'Gemini 4 Argon (High)'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
  ['gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'],
  ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'],
  ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
  ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
  ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
  ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'],
  ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
].map(([id, label]) => ({ id, label }));

const FAMILY_LABELS = {
  'gemini-4-carbon': 'Carbon',
  'gemini-4-neon': 'Neon',
  'gemini-4-hydrogen': 'Hydrogen',
  'gemini-4-argon': 'Argon',
  'gemini-pro-orchestrator': 'Orchestrator',
  'gemini-3.8-flash': 'Flash 3.8',
  'claude-opus-5-5': 'Opus 5.5',
  'claude-sonnet-5-5': 'Sonnet 5.5',
};
const FAMILY_ORDER = Object.keys(FAMILY_LABELS);
const VARIANT_ORDER = ['carbon', 'neon', 'hydrogen', 'argon'];

function capitalize(s) {
  const str = String(s || '');
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : str;
}

function stripParenSuffix(label) {
  return String(label || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
}

export function splitEffort(modelId) {
  const id = String(modelId || '').trim();
  const m = id.match(EFFORT_RE);
  return m ? { base: m[1], effort: m[2] } : { base: id, effort: null };
}

/** Parse `agy.exe models` stdout (`<id>\t<Label>` per line, plus a banner line). */
export function parseAgyModels(stdout) {
  const out = [];
  const seen = new Set();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(\S+)(?:\s+(.*))?$/);
    if (!m) continue;
    const id = m[1];
    // Model ids are lowercase dashed slugs; this skips banners like "Fetching available models...".
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(id) || !id.includes('-')) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: (m[2] || '').trim() || id });
  }
  return out;
}

export function describeAgyModel({ id, label }) {
  const orch = id.match(ORCHESTRATOR_RE);
  if (orch) {
    const variant = orch[1] || 'carbon';
    const niceLabel = label && label !== id ? label : `Orchestrator (${capitalize(variant)})`;
    return {
      id,
      label: niceLabel,
      family: 'gemini-pro-orchestrator',
      familyLabel: 'Orchestrator',
      effort: null,
      variant,
      modelLabel: niceLabel,
      shortLabel: niceLabel,
    };
  }
  const { base, effort } = splitEffort(id);
  if (effort) {
    const familyLabel = FAMILY_LABELS[base] || stripParenSuffix(label) || base;
    return {
      id,
      label: label || id,
      family: base,
      familyLabel,
      effort,
      variant: null,
      modelLabel: familyLabel,
      shortLabel: `${familyLabel} (${EFFORT_LABELS[effort]})`,
    };
  }
  const familyLabel = FAMILY_LABELS[id] || label || id;
  return {
    id,
    label: label || id,
    family: id,
    familyLabel,
    effort: null,
    variant: null,
    modelLabel: familyLabel,
    shortLabel: familyLabel,
  };
}

export function groupAgyModels(described) {
  const families = new Map();
  for (const m of described) {
    let fam = families.get(m.family);
    if (!fam) {
      fam = { id: m.family, label: m.familyLabel, efforts: [], variants: [], models: [] };
      families.set(m.family, fam);
    }
    fam.models.push({ id: m.id, label: m.label, shortLabel: m.shortLabel, effort: m.effort, variant: m.variant });
    if (m.effort && !fam.efforts.includes(m.effort)) fam.efforts.push(m.effort);
    if (m.variant && !fam.variants.includes(m.variant)) fam.variants.push(m.variant);
  }
  const rank = (id) => {
    const i = FAMILY_ORDER.indexOf(id);
    return i >= 0 ? i : FAMILY_ORDER.length;
  };
  const effortRank = (e) => EFFORT_LEVELS.indexOf(e);
  const variantRank = (v) => {
    const i = VARIANT_ORDER.indexOf(v);
    return i >= 0 ? i : VARIANT_ORDER.length;
  };
  return [...families.values()]
    .map((fam) => ({
      ...fam,
      efforts: fam.efforts.sort((a, b) => effortRank(a) - effortRank(b)),
      variants: fam.variants.sort((a, b) => variantRank(a) - variantRank(b)),
      models: fam.models.sort((a, b) => (effortRank(a.effort) - effortRank(b.effort)) || (variantRank(a.variant) - variantRank(b.variant))),
    }))
    .sort((a, b) => rank(a.id) - rank(b.id));
}

function buildAgySnapshot(list, source, { fetchedAt = null, error = null, expiresAt = 0 } = {}) {
  const models = list.map(describeAgyModel);
  return {
    source,
    fetchedAt,
    expiresAt,
    error,
    models,
    ids: new Set(models.map((m) => m.id)),
    families: groupAgyModels(models),
  };
}

function defaultAgyLister(agyBin) {
  return () => new Promise((resolve, reject) => {
    if (!agyBin || !fs.existsSync(agyBin)) {
      reject(new Error('agy binary not found'));
      return;
    }
    execFile(agyBin, ['models'], { windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ''));
    });
  });
}

/** Live Antigravity model list from `agy.exe models`, cached for 5 minutes with a built-in fallback. */
export function createModelCatalog({ agyBin = null, lister = null, ttlMs = MODEL_CACHE_TTL_MS, now = Date.now } = {}) {
  const listAgy = typeof lister === 'function' ? lister : defaultAgyLister(agyBin);
  const fallback = buildAgySnapshot(FALLBACK_AGY_MODELS, 'fallback');
  let cache = null;
  let inflight = null;

  async function refresh() {
    const at = now();
    try {
      const parsed = parseAgyModels(await listAgy());
      if (!parsed.length) throw new Error('agy models returned no models');
      cache = buildAgySnapshot(parsed, 'live', { fetchedAt: new Date(at).toISOString(), expiresAt: at + ttlMs });
    } catch (err) {
      cache = buildAgySnapshot(FALLBACK_AGY_MODELS, 'fallback', {
        fetchedAt: new Date(at).toISOString(),
        error: String(err?.message || err).slice(0, 200),
        expiresAt: at + Math.min(ttlMs, FAILED_FETCH_TTL_MS),
      });
    }
    return cache;
  }

  async function getAgyCatalog({ force = false } = {}) {
    if (!force && cache && now() < cache.expiresAt) return cache;
    if (!inflight) inflight = refresh().finally(() => { inflight = null; });
    return inflight;
  }

  function peekAgyCatalog() {
    return cache || fallback;
  }

  return { getAgyCatalog, peekAgyCatalog };
}

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/** Canonical seat spec from `config.mjs` (lowest-priority fallback). */
export function configDefaultSpec(agent) {
  if (!agent) return { model: null, effort: null, useApi: false };
  if (agent.engine === 'agy') {
    if (!agent.model) return { model: null, effort: null, useApi: false };
    const { base, effort } = splitEffort(agent.model);
    if (!effort) return { model: agent.model, effort: null, useApi: false };
    const effectiveEffort = EFFORT_LEVELS.includes(agent.effort) ? agent.effort : effort;
    return { model: base, effort: effectiveEffort, useApi: false };
  }
  const model = CLAUDE_MODEL_MAP.has(agent.model) ? agent.model : DEFAULT_CLAUDE_SPEC.model;
  const effort = CLAUDE_EFFORTS.includes(agent.effort) ? agent.effort : DEFAULT_CLAUDE_SPEC.effort;
  return { model, effort, useApi: Boolean(agent.useApi) && isApiEligibleClaudeModel(model) };
}

/**
 * Validate + canonicalize a seat model request against `current`.
 * Antigravity specs are stored as `{ model: <family base>, effort }` (or `{ model: <full id>, effort: null }`
 * for effort-less models like Orchestrator); Claude specs as `{ model, effort, useApi }`.
 * Throws an Error with `status: 400` on anything invalid (including `useApi: true` on Fable).
 */
export function normalizeSeatModel(engine, input = {}, { current = null, agyIds = null, apiPoolAvailable = true } = {}) {
  const hasModel = input.model !== undefined && input.model !== null && input.model !== '';
  const hasEffort = input.effort !== undefined && input.effort !== null && input.effort !== '';
  if (hasModel && typeof input.model !== 'string') throw httpError('model must be a string');
  if (hasEffort && typeof input.effort !== 'string') throw httpError('effort must be a string');
  if (input.useApi !== undefined && input.useApi !== null && typeof input.useApi !== 'boolean') {
    throw httpError('useApi must be a boolean');
  }
  const requestedModel = hasModel ? input.model.trim() : null;
  const requestedEffort = hasEffort ? input.effort.trim().toLowerCase() : null;

  if (engine === 'claude') {
    const model = requestedModel || current?.model || DEFAULT_CLAUDE_SPEC.model;
    const info = CLAUDE_MODEL_MAP.get(model);
    if (!info) throw httpError(`Unknown Claude model: ${model}`);
    const effort = requestedEffort || current?.effort || DEFAULT_CLAUDE_SPEC.effort;
    if (!info.efforts.includes(effort)) throw httpError(`Invalid effort "${effort}" for ${info.label}`);
    return { model, effort, useApi: false };
  }

  const ids = agyIds instanceof Set ? agyIds : new Set(agyIds || []);
  const exists = (id) => ids.has(id);

  if (requestedModel) {
    if (exists(requestedModel)) {
      const { base, effort } = splitEffort(requestedModel);
      if (effort) {
        const finalEffort = requestedEffort || effort;
        if (!exists(`${base}-${finalEffort}`)) throw httpError(`Invalid effort "${finalEffort}" for ${base}`);
        return { model: base, effort: finalEffort, useApi: false };
      }
      if (requestedEffort) {
        if (!exists(`${requestedModel}-${requestedEffort}`)) {
          throw httpError(`Model ${requestedModel} has no "${requestedEffort}" effort`);
        }
        return { model: requestedModel, effort: requestedEffort, useApi: false };
      }
      return { model: requestedModel, effort: null, useApi: false };
    }
    const familyIds = [...ids].filter((id) => {
      const parts = splitEffort(id);
      return parts.effort && parts.base === requestedModel;
    });
    if (!familyIds.length) throw httpError(`Unknown Antigravity model: ${requestedModel}`);
    const effort = requestedEffort
      || (current?.effort && exists(`${requestedModel}-${current.effort}`) ? current.effort : null)
      || (exists(`${requestedModel}-high`) ? 'high' : splitEffort(familyIds[0]).effort);
    if (!exists(`${requestedModel}-${effort}`)) throw httpError(`Invalid effort "${effort}" for ${requestedModel}`);
    return { model: requestedModel, effort, useApi: false };
  }

  if (!current?.model) throw httpError('model is required');
  if (!requestedEffort) return { model: current.model, effort: current.effort || null, useApi: false };
  if (!exists(`${current.model}-${requestedEffort}`)) {
    throw httpError(`Invalid effort "${requestedEffort}" for ${current.model}`);
  }
  return { model: current.model, effort: requestedEffort, useApi: false };
}

/** Turn a stored spec into exactly what the CLI receives, plus a human label. */
export function resolveSeatModel(engine, spec, agySnapshot = null) {
  const s = spec || {};
  if (engine === 'claude') {
    const model = s.model || DEFAULT_CLAUDE_SPEC.model;
    const info = CLAUDE_MODEL_MAP.get(model);
    return {
      model,
      modelLabel: info?.label || model,
      effort: s.effort || null,
      useApi: Boolean(s.useApi) && isApiEligibleClaudeModel(model),
    };
  }
  if (!s.model) return { model: null, modelLabel: null, effort: null, useApi: false };
  const cliModel = s.effort && !String(s.model).endsWith(`-${s.effort}`) ? `${s.model}-${s.effort}` : s.model;
  const known = agySnapshot?.models?.find((m) => m.id === cliModel);
  const described = known || describeAgyModel({ id: cliModel, label: '' });
  return { model: cliModel, modelLabel: described.modelLabel, effort: described.effort, useApi: false };
}

export const MODELS_READY = true;
