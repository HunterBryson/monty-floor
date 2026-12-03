import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, readJsonFile } from './fsutil.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_SOURCE_PATH = path.join(__dirname, 'preview-bridge.client.js');
export const BRIDGE_CONFIG_TOKEN = '/*__FLOOR_PREVIEW_CONFIG__*/{}';

export const PREVIEW_PREFIX = '/__preview';
export const TARGET_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Sent on every proxied upstream request; a /__preview request that carries it is a mirror loop. */
export const HOP_HEADER = 'x-floor-preview-hop';

const MAX_REWRITE_BYTES = 25 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_TARGETS = 300;

export const DEFAULT_DISCOVER_PORTS = Object.freeze([
  { port: 3000, label: 'Dev Server (:3000)' },
  { port: 5173, label: 'Vite (:5173)' },
  { port: 4173, label: 'Vite Preview (:4173)' },
  { port: 8080, label: 'Local App (:8080)' },
  { port: 8000, label: 'Local App (:8000)' },
  { port: 3001, label: 'Dev Server (:3001)' },
  { port: 4321, label: 'Astro (:4321)' },
  { port: 8787, label: 'Worker (:8787)' },
]);

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function sendJson(res, status, data) {
  if (res.headersSent) {
    try { res.destroy(); } catch {}
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

function parseIPv4(host) {
  const m = String(host || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every((o) => o >= 0 && o <= 255) ? octets : null;
}

/** Tailscale CGNAT range 100.64.0.0/10 (100.64.0.0 – 100.127.255.255). */
function isTailscaleV4(octets) {
  return Boolean(octets) && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

const METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'metadata', '[fd00:ec2::254]', '100.100.100.200']);

/** Hostname (as produced by WHATWG URL, IPv6 bracketed) allowed as a preview target. */
export function isAllowedPreviewHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') return true;
  if (host.endsWith('.ts.net') && host.length > '.ts.net'.length && /^[a-z0-9.-]+$/.test(host) && !host.startsWith('.')) return true;
  return isTailscaleV4(parseIPv4(host));
}

/** Resolved socket address allowed for an upstream connection (blocks DNS rebinding off-box). */
export function isAllowedPreviewAddress(address) {
  let ip = String(address || '').toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') return true;
  const v4 = parseIPv4(ip);
  if (v4) {
    if (v4[0] === 100 && v4[1] === 100 && v4[2] === 100 && v4[3] === 200) return false; // cloud metadata look-alike
    return (v4[0] === 127 && v4[1] === 0 && v4[2] === 0 && v4[3] === 1) || isTailscaleV4(v4);
  }
  // Tailscale IPv6 ULA fd7a:115c:a1e0::/48
  return net.isIPv6(ip) && /^fd7a:115c:a1e0:/.test(ip);
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

const SHORTHAND_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net|100\.\d{1,3}\.\d{1,3}\.\d{1,3})(:\d{1,5})?([/?#].*)?$/i;

function knownLabelForPort(port) {
  return DEFAULT_DISCOVER_PORTS.find((p) => String(p.port) === String(port))?.label || '';
}

/**
 * Validate a client-supplied preview URL. Only http(s) to loopback or private Tailscale is allowed;
 * metadata IPs, other hosts, other schemes, embedded credentials, and nested /__preview/ paths are 403.
 * Returns `{ ok: true, href, origin, basePath, hostname, port, defaultTitle, url }` or `{ ok: false, status, error }`.
 */
export function validatePreviewUrl(rawUrl) {
  const fail = (status, error) => ({ ok: false, status, error });
  const raw = rawUrl instanceof URL ? rawUrl.href : (typeof rawUrl === 'string' ? rawUrl.trim() : '');
  if (!raw) return fail(400, 'Preview url is required');
  if (raw.length > 2048) return fail(400, 'Preview url is too long');
  if (/[\u0000-\u001f\u007f]/.test(raw)) return fail(400, 'Preview url contains control characters');

  let u = null;
  try { u = new URL(raw); } catch {}
  // Friendly shorthand: "localhost:3000" or "box.tail1234.ts.net/app" => http://...
  if ((!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) && SHORTHAND_HOST_RE.test(raw)) {
    try { u = new URL(`http://${raw}`); } catch { u = null; }
  }
  if (!u) return fail(400, 'Preview url is not a valid absolute URL');
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return fail(403, `Only http:// or https:// preview URLs are allowed (got ${u.protocol})`);
  }
  if (u.username || u.password) return fail(403, 'Preview URLs may not embed credentials');
  const hostname = u.hostname.toLowerCase();
  if (METADATA_HOSTS.has(hostname)) return fail(403, `Cloud metadata endpoint ${hostname} is blocked`);
  if (!isAllowedPreviewHost(hostname)) {
    return fail(403, `Preview host "${hostname}" is not allowed. Only loopback (127.0.0.1, localhost, ::1) or private Tailscale (100.64.0.0/10, *.ts.net) targets can be previewed.`);
  }
  const decodedPath = safeDecode(u.pathname).toLowerCase();
  if (/(^|\/)__preview(\/|$)/.test(decodedPath) || decodedPath.startsWith('/__preview-bridge')) {
    return fail(403, 'Nested previews are blocked: a /__preview/ URL cannot be previewed again');
  }
  const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
  const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  const defaultTitle = (isLoopback && knownLabelForPort(port)) || `${hostname}${u.port ? `:${u.port}` : ''}`;
  return { ok: true, url: u, href: u.href, origin: u.origin, basePath: u.pathname || '/', hostname, port, defaultTitle };
}

/** `dns.lookup` replacement for upstream sockets: every resolved address must still be private. */
export function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) };
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const allowed = (addresses || []).filter((a) => isAllowedPreviewAddress(a.address));
    if (!allowed.length) {
      const blocked = Object.assign(new Error(`Preview host ${hostname} resolved to a non-private address`), { code: 'EPREVIEWBLOCKED' });
      return callback(blocked);
    }
    if (opts.all) return callback(null, allowed);
    return callback(null, allowed[0].address, allowed[0].family);
  });
}

// ---------------------------------------------------------------------------
// Target registry (persisted to stateDir/preview-targets.json, re-seeded from channels)
// ---------------------------------------------------------------------------

export function createPreviewRegistry({ stateDir = null, store = null, maxTargets = DEFAULT_MAX_TARGETS } = {}) {
  const file = stateDir ? path.join(stateDir, 'preview-targets.json') : null;
  const targets = new Map();

  function makeId(channelId, href) {
    return `p-${crypto.createHash('sha256').update(`${channelId || ''}\n${href}`).digest('hex').slice(0, 12)}`;
  }

  function persist() {
    if (!file) return;
    try {
      atomicWriteJson(file, { version: 1, targets: [...targets.values()] });
    } catch {
      // Registry is a cache of validated targets; channels remain the source of truth.
    }
  }

  function prune() {
    if (targets.size <= maxTargets) return;
    const sorted = [...targets.values()].sort((a, b) => Date.parse(a.updatedAt || a.createdAt || 0) - Date.parse(b.updatedAt || b.createdAt || 0));
    for (const t of sorted.slice(0, targets.size - maxTargets)) targets.delete(t.id);
  }

  function buildTarget({ id, url, title, channelId, createdAt }, now = new Date().toISOString()) {
    const v = validatePreviewUrl(url);
    if (!v.ok) throw httpError(v.error, v.status);
    const targetId = typeof id === 'string' && TARGET_ID_RE.test(id) ? id : makeId(channelId, v.href);
    const prev = targets.get(targetId);
    return {
      id: targetId,
      url: v.href,
      origin: v.origin,
      basePath: v.basePath,
      title: (typeof title === 'string' && title.trim().slice(0, 160)) || prev?.title || v.defaultTitle,
      channelId: typeof channelId === 'string' && channelId ? channelId : (prev?.channelId || null),
      createdAt: prev?.createdAt || createdAt || now,
      updatedAt: now,
    };
  }

  function register(input = {}, { save = true } = {}) {
    const target = buildTarget(input);
    targets.set(target.id, target);
    prune();
    if (save) persist();
    return target;
  }

  function load() {
    const raw = file ? readJsonFile(file, null) : null;
    for (const t of Array.isArray(raw?.targets) ? raw.targets : []) {
      try {
        const clean = buildTarget(t, t.updatedAt || t.createdAt);
        targets.set(clean.id, clean);
      } catch {
        // Tampered or no-longer-allowed entries are dropped on load.
      }
    }
    let seeded = 0;
    if (store && typeof store.listActivePreviews === 'function') {
      for (const { channelId, preview } of store.listActivePreviews()) {
        if (preview.kind !== 'web' || !preview.url) continue;
        // Take A plus (Stage B) the A | B contender's second proxy target.
        const entries = [{ id: preview.id, url: preview.url, title: preview.title }];
        if (preview.contenderB?.id && preview.contenderB.url) entries.push(preview.contenderB);
        for (const e of entries) {
          if (targets.has(e.id)) continue;
          try {
            register({ id: e.id, url: e.url, title: e.title, channelId, createdAt: preview.stagedAt }, { save: false });
            seeded += 1;
          } catch {}
        }
      }
    }
    prune();
    if (seeded) persist();
  }

  function get(id) {
    return typeof id === 'string' && TARGET_ID_RE.test(id) ? targets.get(id) || null : null;
  }

  function list() {
    return [...targets.values()];
  }

  /** `/__preview/<id>` + path/query/hash of the given upstream URL (defaults to the staged URL). */
  function proxyUrlFor(target, href = target.url) {
    const u = new URL(href);
    return `${PREVIEW_PREFIX}/${target.id}${u.pathname}${u.search}${u.hash}`;
  }

  /** Split a proxy URL (relative or absolute) into its target + upstream route; null if not a preview URL. */
  function parseProxyUrl(value) {
    const s = typeof value === 'string' ? value.trim() : '';
    if (!s) return null;
    let pathAndQuery = s;
    if (/^https?:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        pathAndQuery = `${u.pathname}${u.search}${u.hash}`;
      } catch {
        return null;
      }
    }
    const m = pathAndQuery.match(/^\/__preview\/([a-z0-9][a-z0-9-]{0,63})(\/[^]*)?$/);
    if (!m) return null;
    const target = get(m[1]);
    if (!target) return null;
    const route = m[2] || '/';
    return { target, route, upstreamUrl: `${target.origin}${route}` };
  }

  load();
  return { register, get, list, proxyUrlFor, parseProxyUrl, makeId, file };
}

// ---------------------------------------------------------------------------
// HTML / CSS rewriting
// ---------------------------------------------------------------------------

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Map a root-relative or upstream-absolute reference into `/__preview/<id>/...`; anything else is untouched. */
export function makeRefMapper(prefix, origin) {
  const hostPart = origin ? origin.replace(/^https?:/i, '') : '';
  return (value) => {
    const v = String(value);
    const lead = v.match(/^\s*/)[0];
    const s = v.slice(lead.length);
    if (s.startsWith('/') && !s.startsWith('//')) {
      if (s === PREVIEW_PREFIX || s.startsWith(`${PREVIEW_PREFIX}/`) || s.startsWith('/__preview-bridge.js')) return v;
      return `${lead}${prefix}${s}`;
    }
    if (origin) {
      for (const base of [origin, hostPart]) {
        if (!base) continue;
        if (s === base) return `${lead}${prefix}/`;
        const next = s.charAt(base.length);
        if (s.startsWith(base) && (next === '/' || next === '?' || next === '#')) {
          const rest = s.slice(base.length);
          return `${lead}${prefix}${rest.startsWith('/') ? rest : `/${rest}`}`;
        }
      }
    }
    return v;
  };
}

const URL_ATTRS = '(?:src|href|xlink:href|action|formaction|poster|data|background|manifest|ping)';
const ATTR_QUOTED_RE = new RegExp(`(\\s${URL_ATTRS}\\s*=\\s*)(["'])([\\s\\S]*?)\\2`, 'gi');
const ATTR_UNQUOTED_RE = new RegExp(`(\\s${URL_ATTRS}\\s*=\\s*)([^\\s>"'\`]+)`, 'gi');
const SRCSET_RE = /(\s(?:srcset|imagesrcset)\s*=\s*)(["'])([\s\S]*?)\2/gi;

export function rewriteCss(css, { targetId, origin }) {
  const mapRef = makeRefMapper(`${PREVIEW_PREFIX}/${targetId}`, origin);
  return String(css)
    .replace(/url\(\s*(["']?)([^"')]*?)\1\s*\)/gi, (all, q, val) => {
      const mapped = mapRef(val);
      return mapped === val ? all : `url(${q}${mapped}${q})`;
    })
    .replace(/(@import\s+)(["'])([^"']*)\2/gi, (all, pre, q, val) => {
      const mapped = mapRef(val);
      return mapped === val ? all : `${pre}${q}${mapped}${q}`;
    });
}

/**
 * Rewrite an upstream HTML document (decoded byte-preservingly as latin1) so it stays inside the proxy:
 * root-relative/upstream-absolute URL attributes are prefixed, any existing <base> is mapped, and right
 * after <head> we inject `<base href>` (when none exists) plus the bridge `<script>`.
 */
export function rewriteHtml(html, { targetId, origin, upstreamUrl, proxyPath }) {
  const prefix = `${PREVIEW_PREFIX}/${targetId}`;
  const mapRef = makeRefMapper(prefix, origin);
  let out = String(html);

  // 1. Existing <base>: map its href into the proxy (before the generic pass, which skips /__preview/ values).
  let hasBase = false;
  out = out.replace(/<base\b[^>]*>/i, (tag) => {
    hasBase = true;
    return tag.replace(/(\shref\s*=\s*)(?:(["'])([\s\S]*?)\2|([^\s>"']+))/i, (all, pre, q, quoted, bare) => {
      const val = quoted !== undefined ? quoted : bare;
      let mapped = null;
      try {
        const abs = new URL(val, upstreamUrl);
        if (abs.origin === origin) mapped = `${prefix}${abs.pathname}${abs.search}${abs.hash}`;
      } catch {}
      return mapped ? `${pre}"${escapeAttr(mapped)}"` : all;
    });
  });

  // 2. URL-bearing attributes, srcset lists, and inline CSS url()/@import.
  out = out.replace(ATTR_QUOTED_RE, (all, pre, q, val) => {
    const mapped = mapRef(val);
    return mapped === val ? all : `${pre}${q}${mapped}${q}`;
  });
  out = out.replace(ATTR_UNQUOTED_RE, (all, pre, val) => {
    const mapped = mapRef(val);
    return mapped === val ? all : `${pre}${mapped}`;
  });
  out = out.replace(SRCSET_RE, (all, pre, q, val) => {
    const mapped = val.split(',').map((part) => {
      const m = part.match(/^(\s*)(\S+)([\s\S]*)$/);
      return m ? `${m[1]}${mapRef(m[2])}${m[3]}` : part;
    }).join(',');
    return mapped === val ? all : `${pre}${q}${mapped}${q}`;
  });
  out = rewriteCss(out, { targetId, origin });

  // 3. Inject <base> + bridge script right after <head> (or <html>, or the doctype, or the very start).
  const baseHref = proxyPath || `${prefix}/`;
  const inject = `${hasBase ? '' : `<base href="${escapeAttr(baseHref)}">`}<script src="/__preview-bridge.js?target=${encodeURIComponent(targetId)}"></script>`;
  let idx = -1;
  const headM = out.match(/<head(?:\s[^>]*)?>/i);
  if (headM) idx = headM.index + headM[0].length;
  if (idx < 0) {
    const htmlM = out.match(/<html(?:\s[^>]*)?>/i);
    if (htmlM) idx = htmlM.index + htmlM[0].length;
  }
  if (idx < 0) {
    const dt = out.match(/^(?:\xEF\xBB\xBF)?\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i);
    idx = dt ? dt[0].length : 0;
  }
  if (idx === 0 && out.startsWith('\xEF\xBB\xBF')) idx = 3; // keep a UTF-8 BOM first
  return `${out.slice(0, idx)}${inject}${out.slice(idx)}`;
}

// ---------------------------------------------------------------------------
// Proxy
// ---------------------------------------------------------------------------

const FORWARD_REQ_HEADERS = new Set([
  'accept', 'accept-language', 'content-type', 'content-length', 'cache-control', 'pragma',
  'if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range', 'range',
  'authorization', 'cookie', 'last-event-id', 'user-agent', 'dnt',
]);

const DROP_RES_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer',
  'proxy-authenticate', 'x-frame-options', 'content-security-policy', 'content-security-policy-report-only',
  'strict-transport-security', 'clear-site-data', 'service-worker-allowed', 'public-key-pins', 'alt-svc',
]);

function rewriteSetCookie(cookie, prefix) {
  let hasPath = false;
  const parts = String(cookie).split(';')
    .filter((p) => !/^\s*domain\s*=/i.test(p))
    .map((p) => {
      const m = p.match(/^(\s*path\s*=\s*)(.*)$/i);
      if (!m) return p;
      hasPath = true;
      const v = m[2].trim();
      return v.startsWith('/') && !v.startsWith(`${PREVIEW_PREFIX}/`) ? `${m[1]}${prefix}${v}` : p;
    });
  if (!hasPath) parts.push(` Path=${prefix}/`);
  return parts.join(';');
}

function decoderFor(encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return { ok: true, stream: null };
  if (enc === 'gzip' || enc === 'x-gzip') return { ok: true, stream: zlib.createGunzip() };
  if (enc === 'deflate') return { ok: true, stream: zlib.createInflate() };
  if (enc === 'br') return { ok: true, stream: zlib.createBrotliDecompress() };
  return { ok: false, stream: null };
}

export function createPreviewProxy({ registry, bridgeSourcePath = BRIDGE_SOURCE_PATH, connectTimeoutMs = UPSTREAM_CONNECT_TIMEOUT_MS } = {}) {
  let bridgeSource = null;
  function getBridgeSource() {
    if (bridgeSource === null) bridgeSource = fs.readFileSync(bridgeSourcePath, 'utf8');
    return bridgeSource;
  }

  function serveBridge(req, res, parsed) {
    const raw = parsed.searchParams.get('target') || '';
    const targetId = TARGET_ID_RE.test(raw) ? raw : '';
    const target = targetId ? registry.get(targetId) : null;
    const config = { targetId, origin: target ? target.origin : '', prefix: targetId ? `${PREVIEW_PREFIX}/${targetId}` : '' };
    const json = JSON.stringify(config).replace(/</g, '\\u003c');
    const code = getBridgeSource().replace(BRIDGE_CONFIG_TOKEN, `/*__FLOOR_PREVIEW_CONFIG__*/${json}`);
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': Buffer.byteLength(code),
    });
    res.end(req.method === 'HEAD' ? undefined : code);
  }

  /** Map the browser's Referer (a /__preview/ page) to the matching upstream URL; null if not mappable. */
  function upstreamReferer(referer, target) {
    if (!referer) return null;
    const parsedRef = registry.parseProxyUrl(String(referer));
    return parsedRef && parsedRef.target.id === target.id ? parsedRef.upstreamUrl : null;
  }

  function mapLocation(location, target, upstream) {
    try {
      const abs = new URL(String(location), upstream);
      if (abs.origin === target.origin) return `${PREVIEW_PREFIX}/${target.id}${abs.pathname}${abs.search}${abs.hash}`;
    } catch {}
    return location;
  }

  function buildResponseHeaders(upRes, target, upstream, { rewriting }) {
    const prefix = `${PREVIEW_PREFIX}/${target.id}`;
    const headers = {};
    for (const [key, value] of Object.entries(upRes.headers)) {
      const k = key.toLowerCase();
      if (DROP_RES_HEADERS.has(k)) continue;
      if (rewriting && (k === 'content-length' || k === 'content-encoding' || k === 'content-md5')) continue;
      if (k === 'location') headers[k] = mapLocation(value, target, upstream);
      else if (k === 'set-cookie') headers[k] = (Array.isArray(value) ? value : [value]).map((c) => rewriteSetCookie(c, prefix));
      else headers[k] = value;
    }
    return headers;
  }

  function streamThrough(upReq, source, res, status, headers) {
    res.writeHead(status, headers);
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    pipeline(source, res, (err) => {
      if (err) {
        try { upReq.destroy(); } catch {}
      }
    });
  }

  function bufferAndRewrite(upReq, upRes, res, status, headers, kind, ctx) {
    const decoder = decoderFor(upRes.headers['content-encoding']);
    if (!decoder.ok) {
      // Unknown encoding: never rewrite garbage; pass the original bytes through untouched.
      const passHeaders = { ...headers };
      if (upRes.headers['content-encoding']) passHeaders['content-encoding'] = upRes.headers['content-encoding'];
      if (upRes.headers['content-length']) passHeaders['content-length'] = upRes.headers['content-length'];
      return streamThrough(upReq, upRes, res, status, passHeaders);
    }
    let source = upRes;
    if (decoder.stream) {
      source = decoder.stream;
      pipeline(upRes, decoder.stream, () => {});
    }
    const chunks = [];
    let size = 0;
    let settled = false;

    const onData = (chunk) => {
      size += chunk.length;
      chunks.push(chunk);
      if (size > MAX_REWRITE_BYTES && !settled) {
        // Too big to rewrite safely: flush what we have and stream the rest verbatim (decoded).
        settled = true;
        source.removeListener('data', onData);
        source.removeListener('end', onEnd);
        res.writeHead(status, headers);
        for (const c of chunks) res.write(c);
        chunks.length = 0;
        pipeline(source, res, (err) => {
          if (err) {
            try { upReq.destroy(); } catch {}
          }
        });
      }
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      if (res.destroyed || res.writableEnded) return;
      const buf = Buffer.concat(chunks);
      let body = buf;
      const utf16 = buf.length >= 2 && ((buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe));
      if (!utf16) {
        const text = buf.toString('latin1'); // byte-preserving for any ASCII-compatible charset
        body = Buffer.from(kind === 'html' ? rewriteHtml(text, ctx) : rewriteCss(text, ctx), 'latin1');
      }
      headers['content-length'] = String(body.length);
      res.writeHead(status, headers);
      res.end(body);
    };
    source.on('data', onData);
    source.on('end', onEnd);
    source.on('error', (err) => {
      if (settled) {
        try { res.destroy(); } catch {}
        return;
      }
      settled = true;
      sendJson(res, 502, { error: `Preview upstream body failed: ${err.message}` });
    });
  }

  function proxyRequest(req, res, parsed, targetId, restPath) {
    const target = registry.get(targetId);
    if (!target) return sendJson(res, 404, { error: 'Preview target not found', targetId });
    if (restPath === undefined) {
      res.writeHead(307, { Location: `${PREVIEW_PREFIX}/${target.id}/${parsed.search}`, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (req.headers[HOP_HEADER]) return sendJson(res, 508, { error: 'Preview proxy loop detected' });
    if (/^\/__preview(\/|-bridge|$)/i.test(safeDecode(restPath))) {
      return sendJson(res, 403, { error: 'Nested previews are blocked: /__preview/ cannot be proxied inside /__preview/' });
    }
    if (String(req.headers['service-worker'] || '').toLowerCase() === 'script') {
      return sendJson(res, 403, { error: 'Service workers are disabled inside previews' });
    }

    let upstream;
    try {
      upstream = new URL(`${target.origin}${restPath}${parsed.search}`);
    } catch {
      return sendJson(res, 400, { error: 'Invalid preview path' });
    }
    if (upstream.origin !== target.origin) return sendJson(res, 403, { error: 'Preview path escaped its target origin' });
    const check = validatePreviewUrl(upstream.href);
    if (!check.ok) return sendJson(res, check.status, { error: check.error });

    const method = req.method || 'GET';
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const k = key.toLowerCase();
      if (FORWARD_REQ_HEADERS.has(k) || (k.startsWith('x-') && !k.startsWith('x-forwarded') && !k.startsWith('x-floor') && k !== 'x-real-ip')) {
        headers[k] = value;
      }
    }
    headers.host = upstream.host;
    headers['accept-encoding'] = 'identity'; // HTML/CSS rewriting must never meet gzipped bytes
    headers[HOP_HEADER] = '1';
    headers['x-forwarded-prefix'] = `${PREVIEW_PREFIX}/${target.id}`;
    if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;
    if (req.headers.origin) headers.origin = target.origin;
    const ref = upstreamReferer(req.headers.referer, target);
    if (ref) headers.referer = ref;

    const mod = upstream.protocol === 'https:' ? https : http;
    let upReq;
    try {
      upReq = mod.request(upstream, { method, headers, lookup: guardedLookup });
    } catch (err) {
      return sendJson(res, 502, { error: `Preview upstream request failed: ${err.message}` });
    }

    res.on('close', () => {
      if (!res.writableFinished) {
        try { upReq.destroy(); } catch {}
      }
    });
    upReq.setTimeout(connectTimeoutMs, () => upReq.destroy(Object.assign(new Error('Preview upstream timed out'), { code: 'ETIMEDOUT' })));
    upReq.on('error', (err) => {
      if (res.destroyed || res.writableEnded) return;
      const status = err.code === 'EPREVIEWBLOCKED' ? 403 : (err.code === 'ETIMEDOUT' ? 504 : 502);
      sendJson(res, status, { error: `Preview upstream unavailable: ${err.message}`, code: err.code || null, url: upstream.href });
    });
    upReq.on('response', (upRes) => {
      upReq.setTimeout(0);
      if (res.destroyed || res.writableEnded) {
        upRes.destroy();
        return;
      }
      const status = upRes.statusCode || 502;
      const ctype = String(upRes.headers['content-type'] || '').toLowerCase();
      const hasBody = method !== 'HEAD' && status !== 204 && status !== 304 && status >= 200;
      const kind = /text\/html|application\/xhtml\+xml/.test(ctype) ? 'html' : (/text\/css/.test(ctype) ? 'css' : null);
      const rewriting = Boolean(kind) && hasBody;
      const outHeaders = buildResponseHeaders(upRes, target, upstream, { rewriting });
      upRes.on('error', () => {
        try { res.destroy(); } catch {}
      });
      if (rewriting) {
        return bufferAndRewrite(upReq, upRes, res, status, outHeaders, kind, {
          targetId: target.id,
          origin: target.origin,
          upstreamUrl: upstream.href,
          proxyPath: `${PREVIEW_PREFIX}/${target.id}${restPath}${parsed.search}`,
        });
      }
      if (/text\/event-stream/.test(ctype)) {
        outHeaders['cache-control'] = 'no-cache, no-transform';
        outHeaders['x-accel-buffering'] = 'no';
      }
      if (!hasBody) {
        res.writeHead(status, outHeaders);
        upRes.resume();
        return res.end();
      }
      return streamThrough(upReq, upRes, res, status, outHeaders);
    });

    if (method === 'GET' || method === 'HEAD') {
      upReq.end();
      req.resume();
    } else {
      pipeline(req, upReq, () => {});
    }
    return undefined;
  }

  /**
   * Escape hatch for root-relative requests the shim/rewriter could not catch (module imports, CSS
   * @import chains, `el.src = '/x.png'`): if the Referer is a preview page, bounce the request back
   * into that preview with a 307. Top-level navigations are never hijacked.
   */
  function refererRedirect(req, parsed) {
    const referer = req.headers.referer;
    if (!referer || String(req.headers['sec-fetch-dest'] || '').toLowerCase() === 'document') return null;
    let ref;
    try { ref = new URL(String(referer)); } catch { return null; }
    if (ref.host !== req.headers.host) return null;
    const m = ref.pathname.match(/^\/__preview\/([a-z0-9][a-z0-9-]{0,63})\//);
    if (!m || !registry.get(m[1])) return null;
    if (parsed.pathname === PREVIEW_PREFIX || parsed.pathname.startsWith(`${PREVIEW_PREFIX}/`) || parsed.pathname === '/__preview-bridge.js') return null;
    return `${PREVIEW_PREFIX}/${m[1]}${parsed.pathname}${parsed.search}`;
  }

  /** Returns true when the request was a preview request (and has been / is being answered). */
  function handle(req, res, parsed) {
    const pathname = parsed.pathname;
    if (pathname === '/__preview-bridge.js') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method not allowed' });
      } else {
        serveBridge(req, res, parsed);
      }
      return true;
    }
    if (pathname === PREVIEW_PREFIX || pathname === `${PREVIEW_PREFIX}/`) {
      sendJson(res, 404, { error: 'Preview target id is required' });
      return true;
    }
    const m = pathname.match(/^\/__preview\/([^/]+)(\/.*)?$/);
    if (m) {
      if (!TARGET_ID_RE.test(m[1])) {
        sendJson(res, 404, { error: 'Preview target not found' });
      } else {
        proxyRequest(req, res, parsed, m[1], m[2]);
      }
      return true;
    }
    const redirect = refererRedirect(req, parsed);
    if (redirect) {
      res.writeHead(307, { Location: redirect, 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    return false;
  }

  return { handle, serveBridge, getBridgeSource };
}

// ---------------------------------------------------------------------------
// Live discovery
// ---------------------------------------------------------------------------

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

/** One fast liveness probe: any HTTP response within the deadline counts as alive (title is a bonus). */
export function probeUrl(url, { timeoutMs = 450 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    let status = null;
    let title = null;
    let req = null;
    let timer = null;
    const finish = (alive, extra = {}) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { req?.destroy(); } catch {}
      resolve({ alive, status, title, ms: Date.now() - started, ...extra });
    };
    timer = setTimeout(() => finish(status !== null, status === null ? { error: 'timeout' } : {}), timeoutMs);
    try {
      const u = new URL(url);
      const mod = u.protocol === 'https:' ? https : http;
      req = mod.request(u, {
        method: 'GET',
        agent: false,
        lookup: guardedLookup,
        headers: { accept: 'text/html,*/*;q=0.5', 'accept-encoding': 'identity', 'user-agent': 'TheFloor-PreviewDiscover/1' },
      });
    } catch (err) {
      finish(false, { error: err.message });
      return;
    }
    req.on('response', (res) => {
      status = res.statusCode;
      if (!/text\/html/i.test(String(res.headers['content-type'] || ''))) return finish(true);
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const m = buf.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        if (m) {
          title = decodeEntities(m[1]).replace(/\s+/g, ' ').trim().slice(0, 120) || null;
          finish(true);
        } else if (buf.length > 32 * 1024) {
          finish(true);
        }
      });
      res.on('end', () => finish(true));
      res.on('error', () => finish(true));
      return undefined;
    });
    req.on('error', (err) => finish(false, { error: err.code || err.message }));
    req.end();
  });
}

/**
 * Probe well-known local ports (plus extras) in parallel, and any channel-staged web previews.
 * `ports`: Array<number | { port, label }>. `staged`: Array<{ channelId, channelName, preview }>.
 */
export async function discoverPreviewTargets({ ports = DEFAULT_DISCOVER_PORTS, timeoutMs = 450, staged = [], selfPort = null } = {}) {
  const seen = new Set();
  const list = [];
  for (const entry of ports) {
    const port = Number(typeof entry === 'object' && entry ? entry.port : entry);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || seen.has(port)) continue;
    seen.add(port);
    const label = (typeof entry === 'object' && entry?.label) || knownLabelForPort(port) || `Local :${port}`;
    list.push({ port, label, source: DEFAULT_DISCOVER_PORTS.some((d) => d.port === port) ? 'known' : 'extra' });
  }
  const discovered = await Promise.all(list.map(async (t) => {
    const url = `http://127.0.0.1:${t.port}/`;
    const probe = await probeUrl(url, { timeoutMs });
    return {
      label: t.label,
      url,
      port: t.port,
      alive: probe.alive,
      status: probe.status,
      title: probe.title,
      ms: probe.ms,
      source: t.source,
      ...(selfPort && t.port === selfPort ? { self: true } : {}),
    };
  }));
  const stagedOut = await Promise.all(staged.map(async ({ channelId, channelName, preview }) => {
    const v = validatePreviewUrl(preview.url);
    const probe = v.ok ? await probeUrl(v.href, { timeoutMs }) : { alive: false, status: null, title: null, ms: 0 };
    return {
      label: preview.title,
      url: preview.url,
      port: v.ok ? v.port : null,
      alive: probe.alive,
      status: probe.status,
      title: probe.title,
      ms: probe.ms,
      source: 'staged',
      channelId,
      channelName,
      previewId: preview.id,
      proxyUrl: preview.proxyUrl,
    };
  }));
  return { discovered, staged: stagedOut };
}
