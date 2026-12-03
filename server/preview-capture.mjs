/**
 * Real 2x PC-Chromium capture engine for Preview Studio (zero npm deps).
 *
 * Launches a throwaway headless Chrome/Edge, drives it over the DevTools Protocol with Node's built-in
 * `WebSocket`, and returns three things for one live preview page:
 *   1. `beforePng`    clean 2x viewport shot (no ink) — the "Before" half of Before / After,
 *   2. `annotatedPng` the same viewport with Hunter's lime boxes / pins / arrows / #n badges drawn in-page,
 *   3. `crops`        per-mark 2x-zoomed close-ups (`clip.scale = 2` on top of deviceScaleFactor 2).
 * The browser process tree and its temp profile are always torn down in `finally`.
 */
import { spawn, spawnSync } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAllowedPreviewAddress, probeUrl, validatePreviewUrl } from './preview-proxy.mjs';

export const DEFAULT_CAPTURE_VIEWPORT = Object.freeze({ width: 1440, height: 900 });
export const DEVICE_SCALE_FACTOR = 2;
export const MAX_CROPS = 6;
export const CROP_PAD = 48;
export const CROP_MIN_W = 180;
export const CROP_MIN_H = 120;
/** Longest edge (device px) a single close-up may reach; larger crops fall back to a smaller zoom. */
export const MAX_CROP_EDGE_PX = 3200;
export const TEMP_PREFIX = 'floor-capture-';
export const MARK_HEX = Object.freeze({ lime: '#c3e04a', red: '#ed4245', green: '#23a55a' });
const SETTLE_MS = 250;
const OVERLAY_ID = '__floor_capture_overlay__';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const r1 = (n) => Math.round(n * 10) / 10;

function captureError(message, code = 'ECAPTURE') {
  return Object.assign(new Error(message), { code });
}

export function isPng(buf) {
  return Buffer.isBuffer(buf) && buf.length > 24 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

/** `{ width, height }` from a PNG's IHDR (null if not a PNG). */
export function pngSize(buf) {
  if (!isPng(buf)) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// ---------------------------------------------------------------------------
// Browser discovery
// ---------------------------------------------------------------------------

export function browserCandidates(env = process.env) {
  const list = [];
  if (env.FLOOR_BROWSER_BIN) list.push(env.FLOOR_BROWSER_BIN);
  if (process.platform === 'win32') {
    list.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    );
    if (env.LOCALAPPDATA) list.push(path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    list.push(
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    );
  } else if (process.platform === 'darwin') {
    list.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    list.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  return [...new Set(list.filter(Boolean))];
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/** First installed Chrome/Edge binary (FLOOR_BROWSER_BIN wins), or null. */
export function findBrowserBinary({ env = process.env, exists = isFile } = {}) {
  for (const candidate of browserCandidates(env)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Mark geometry (pure; page CSS px)
// ---------------------------------------------------------------------------

function rectOk(r) {
  return Boolean(r) && finite(r.left) && finite(r.top) && finite(r.width) && finite(r.height);
}

function bboxOfPoints(pts) {
  if (!pts.length) return null;
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const p of pts) {
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
  }
  return { left: minX, top: minY, width: maxX - minX, height: maxY - minY };
}

const centerOf = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
const pinBox = (p) => ({ left: p.x - 12, top: p.y - 12, width: 24, height: 24 });

/** A mark's own page rect: `pageRect`, else viewport `rect` + the mark's scroll. */
function markPageRect(m) {
  if (rectOk(m.pageRect)) return m.pageRect;
  if (rectOk(m.rect)) return { ...m.rect, left: m.rect.left + (Number(m.scrollX) || 0), top: m.rect.top + (Number(m.scrollY) || 0) };
  return null;
}

/**
 * Normalize any mark (server-normalized or raw) into drawable page-space geometry:
 * `{ num, kind, color, shape: 'box'|'pin'|'stroke'|'arrow', rect?, point?, points?, bbox }` or null.
 */
export function markGeometry(m, index = 0) {
  if (!m || typeof m !== 'object') return null;
  const num = Number(m.n ?? m.num) || index + 1;
  const kind = typeof m.kind === 'string' ? m.kind : 'draw';
  const color = MARK_HEX[m.color] ? m.color : 'lime';
  const pts = (Array.isArray(m.points) ? m.points : [])
    .map((p) => ({ x: Number(p?.x), y: Number(p?.y) }))
    .filter((p) => finite(p.x) && finite(p.y));
  const own = markPageRect(m);
  const domRect = rectOk(m.dom?.pageRect) ? m.dom.pageRect : null;
  const base = { num, kind, color };

  if (kind === 'pin') {
    let point = pts[0] || null;
    if (!point && own) point = own.width || own.height ? centerOf(own) : { x: own.left, y: own.top };
    if (!point && domRect) point = centerOf(domRect);
    return point ? { ...base, shape: 'pin', point, bbox: pinBox(point) } : null;
  }
  if (kind === 'arrow') {
    let points = pts.length >= 2 ? pts : null;
    const targetRect = rectOk(m.targetDom?.pageRect) ? m.targetDom.pageRect : null;
    if (!points && domRect && targetRect) points = [centerOf(domRect), centerOf(targetRect)];
    if (points) return { ...base, shape: 'arrow', points, bbox: bboxOfPoints(points) };
    const r = own || domRect;
    return r ? { ...base, shape: 'box', rect: r, bbox: r } : null;
  }
  if (kind === 'box') {
    const rect = own || bboxOfPoints(pts) || domRect;
    return rect ? { ...base, shape: 'box', rect, bbox: rect } : null;
  }
  if ((kind === 'draw' || kind === 'circle') && pts.length >= 2) {
    return { ...base, shape: 'stroke', points: pts, bbox: bboxOfPoints(pts) };
  }
  const rect = own && (own.width || own.height) ? own : domRect;
  if (rect) return { ...base, shape: 'box', rect, bbox: rect };
  if (own) {
    const point = { x: own.left, y: own.top };
    return { ...base, shape: 'pin', point, bbox: pinBox(point) };
  }
  return null;
}

/** Page-space geometry -> viewport-space drawing spec for the in-page SVG overlay. */
export function overlaySpec(geoms, { scrollX = 0, scrollY = 0, width, height }) {
  const shift = (p) => ({ x: r1(p.x - scrollX), y: r1(p.y - scrollY) });
  const win = { left: scrollX - 24, top: scrollY - 24, width: width + 48, height: height + 48 };
  // Marks entirely outside this viewport are left out (no stray badges clamped into a corner).
  const visible = geoms.filter((g) => g.bbox && rectsIntersect({ ...g.bbox, width: Math.max(1, g.bbox.width), height: Math.max(1, g.bbox.height) }, win));
  return {
    width,
    height,
    marks: visible.map((g) => ({
      num: g.num,
      shape: g.shape,
      hex: MARK_HEX[g.color] || MARK_HEX.lime,
      ...(g.rect ? { rect: { left: r1(g.rect.left - scrollX), top: r1(g.rect.top - scrollY), width: r1(g.rect.width), height: r1(g.rect.height) } } : {}),
      ...(g.point ? { point: shift(g.point) } : {}),
      ...(g.points ? { points: g.points.map(shift) } : {}),
    })),
  };
}

export function rectsIntersect(a, b) {
  return a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top;
}

/**
 * Padded close-up rectangle (page CSS px — CDP `clip` is document-relative) for a mark bbox: 48px padding,
 * at least 180×120, clamped inside the visible viewport window `{ scrollX, scrollY, width, height }`.
 * Null when the bbox doesn't intersect that window.
 */
export function computeCropRect(bbox, view, { pad = CROP_PAD, minW = CROP_MIN_W, minH = CROP_MIN_H } = {}) {
  if (!bbox) return null;
  const win = { left: view.scrollX || 0, top: view.scrollY || 0, width: view.width, height: view.height };
  if (!rectsIntersect({ ...bbox, width: Math.max(1, bbox.width), height: Math.max(1, bbox.height) }, win)) return null;
  let left = bbox.left - pad;
  let top = bbox.top - pad;
  let width = bbox.width + pad * 2;
  let height = bbox.height + pad * 2;
  if (width < minW) { left -= (minW - width) / 2; width = minW; }
  if (height < minH) { top -= (minH - height) / 2; height = minH; }
  width = Math.min(width, win.width);
  height = Math.min(height, win.height);
  left = clamp(left, win.left, win.left + win.width - width);
  top = clamp(top, win.top, win.top + win.height - height);
  return { x: Math.round(left), y: Math.round(top), width: Math.round(width), height: Math.round(height) };
}
// ---------------------------------------------------------------------------
// In-page overlay (serialized with .toString() and run inside the page via Runtime.evaluate)
// ---------------------------------------------------------------------------

function drawOverlayInPage(spec, overlayId) {
  const NS = 'http://www.w3.org/2000/svg';
  const old = document.getElementById(overlayId);
  if (old) old.remove();
  if (!spec) return true;
  const host = document.createElement('div');
  host.id = overlayId;
  const css = {
    position: 'fixed', left: '0px', top: '0px', right: 'auto', bottom: 'auto',
    width: `${spec.width}px`, height: `${spec.height}px`, margin: '0', padding: '0', border: '0',
    'z-index': '2147483647', 'pointer-events': 'none', transform: 'none', filter: 'none',
    opacity: '1', display: 'block', overflow: 'visible', background: 'transparent',
  };
  for (const [k, val] of Object.entries(css)) host.style.setProperty(k, val, 'important');
  // Shadow root: page CSS (svg { display:none }, * { stroke… }) can never restyle the ink.
  const root = typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'open' }) : host;
  const el = (tag, attrs, parent) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, val] of Object.entries(attrs || {})) n.setAttribute(k, String(val));
    if (parent) parent.appendChild(n);
    return n;
  };
  const fmt = (n) => (Math.round(n * 10) / 10).toString();
  const smooth = (pts) => {
    if (pts.length < 3) return pts.map((p, i) => `${i ? 'L' : 'M'}${fmt(p.x)} ${fmt(p.y)}`).join('');
    let d = `M${fmt(pts[0].x)} ${fmt(pts[0].y)}`;
    for (let i = 1; i < pts.length - 1; i += 1) {
      d += `Q${fmt(pts[i].x)} ${fmt(pts[i].y)} ${fmt((pts[i].x + pts[i + 1].x) / 2)} ${fmt((pts[i].y + pts[i + 1].y) / 2)}`;
    }
    const last = pts[pts.length - 1];
    return `${d}L${fmt(last.x)} ${fmt(last.y)}`;
  };
  const arrowHead = (pts, size) => {
    const tip = pts[pts.length - 1];
    let base = pts[0];
    for (let i = pts.length - 2; i >= 0; i -= 1) {
      if (Math.hypot(tip.x - pts[i].x, tip.y - pts[i].y) >= size) { base = pts[i]; break; }
    }
    const ang = Math.atan2(tip.y - base.y, tip.x - base.x);
    const a1 = ang + Math.PI - 0.46;
    const a2 = ang + Math.PI + 0.46;
    return `M${fmt(tip.x)} ${fmt(tip.y)}L${fmt(tip.x + size * Math.cos(a1))} ${fmt(tip.y + size * Math.sin(a1))}` +
      `L${fmt(tip.x + size * Math.cos(a2))} ${fmt(tip.y + size * Math.sin(a2))}Z`;
  };
  const svg = el('svg', { width: spec.width, height: spec.height, viewBox: `0 0 ${spec.width} ${spec.height}`, style: 'display:block;overflow:visible' });
  const badges = [];
  for (const m of spec.marks) {
    const g = el('g', { style: `filter: drop-shadow(0 0 6px ${m.hex}b3)` }, svg);
    let anchor = null;
    if (m.shape === 'box' && m.rect) {
      const w = Math.max(2, m.rect.width);
      const h = Math.max(2, m.rect.height);
      el('rect', { x: m.rect.left, y: m.rect.top, width: w, height: h, rx: 6, ry: 6, fill: m.hex, 'fill-opacity': 0.1, stroke: m.hex, 'stroke-opacity': 0.3, 'stroke-width': 7 }, g);
      el('rect', { x: m.rect.left, y: m.rect.top, width: w, height: h, rx: 6, ry: 6, fill: 'none', stroke: m.hex, 'stroke-width': 2.5 }, g);
      anchor = { x: m.rect.left + w, y: m.rect.top, box: true };
    } else if (m.shape === 'pin' && m.point) {
      el('circle', { cx: m.point.x, cy: m.point.y, r: 13, fill: m.hex, 'fill-opacity': 0.14, stroke: m.hex, 'stroke-opacity': 0.3, 'stroke-width': 6 }, g);
      el('circle', { cx: m.point.x, cy: m.point.y, r: 9, fill: 'none', stroke: m.hex, 'stroke-width': 2.5 }, g);
      el('circle', { cx: m.point.x, cy: m.point.y, r: 3.2, fill: m.hex }, g);
      anchor = { x: m.point.x + 15, y: m.point.y - 15 };
    } else if ((m.shape === 'arrow' || m.shape === 'stroke') && m.points && m.points.length) {
      const d = smooth(m.points);
      el('path', { d, fill: 'none', stroke: m.hex, 'stroke-opacity': 0.28, 'stroke-width': 9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, g);
      el('path', { d, fill: 'none', stroke: m.hex, 'stroke-width': 3.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, g);
      if (m.shape === 'arrow' && m.points.length >= 2) {
        el('path', { d: arrowHead(m.points, 16), fill: m.hex, stroke: m.hex, 'stroke-width': 1.5, 'stroke-linejoin': 'round' }, g);
        anchor = { x: m.points[0].x, y: m.points[0].y };
      } else {
        let maxX = -Infinity;
        let minY = Infinity;
        for (const p of m.points) { maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); }
        anchor = { x: maxX, y: minY };
      }
    }
    if (anchor) badges.push({ num: m.num, hex: m.hex, anchor });
  }
  // `#n` badges last so they always sit above every stroke.
  for (const b of badges) {
    const label = `#${b.num}`;
    const bh = 20;
    const bw = Math.max(bh, label.length * 7.6 + 12);
    const bx = Math.max(2, Math.min(spec.width - bw - 2, b.anchor.box ? b.anchor.x - bw - 4 : b.anchor.x - bw / 2));
    const by = Math.max(2, Math.min(spec.height - bh - 2, b.anchor.y - bh / 2));
    const g = el('g', {}, svg);
    el('rect', { x: bx, y: by, width: bw, height: bh, rx: bh / 2, ry: bh / 2, fill: b.hex, stroke: 'rgba(13,14,17,0.85)', 'stroke-width': 1.5 }, g);
    const t = el('text', {
      x: bx + bw / 2, y: by + bh / 2 + 0.5, fill: '#111214', 'text-anchor': 'middle', 'dominant-baseline': 'central',
      'font-family': 'Inter, "Segoe UI", system-ui, sans-serif', 'font-size': 12, 'font-weight': 800,
    }, g);
    t.textContent = label;
  }
  root.appendChild(svg);
  document.documentElement.appendChild(host);
  return true;
}

// ---------------------------------------------------------------------------
// Minimal CDP client over Node's built-in WebSocket
// ---------------------------------------------------------------------------

export function connectCdp(wsUrl, { timeoutMs = 5000 } = {}) {
  if (typeof WebSocket !== 'function') return Promise.reject(captureError('Built-in WebSocket is unavailable (Node 22+ required)', 'ENOWS'));
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 0;
    let closed = false;
    let opened = false;
    const pending = new Map();
    const listeners = new Set();
    const waiters = new Set();
    const failAll = (err) => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      pending.clear();
    };
    const openTimer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(captureError('Timed out connecting to the DevTools WebSocket', 'ETIMEDOUT'));
    }, timeoutMs);

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(captureError(`${p.method}: ${msg.error.message || 'CDP error'}`, 'ECDP'));
        else p.resolve(msg.result || {});
        return;
      }
      if (msg.method) {
        for (const fn of [...listeners]) {
          try { fn(msg.method, msg.params || {}, msg.sessionId || null); } catch {}
        }
      }
    });
    ws.addEventListener('close', () => {
      closed = true;
      failAll(captureError('DevTools connection closed', 'ECLOSED'));
      if (!opened) {
        clearTimeout(openTimer);
        reject(captureError('DevTools WebSocket closed before opening', 'ECDP'));
      }
    });
    ws.addEventListener('error', () => {
      if (!opened) {
        clearTimeout(openTimer);
        reject(captureError('DevTools WebSocket failed to connect', 'ECDP'));
      }
    });
    ws.addEventListener('open', () => {
      opened = true;
      clearTimeout(openTimer);
      const api = {
        send(method, params = {}, { sessionId = null, timeoutMs: t = 10_000 } = {}) {
          if (closed) return Promise.reject(captureError('DevTools connection closed', 'ECLOSED'));
          return new Promise((res, rej) => {
            nextId += 1;
            const id = nextId;
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(captureError(`${method} timed out`, 'ETIMEDOUT'));
            }, Math.max(50, t));
            pending.set(id, { resolve: res, reject: rej, timer, method });
            try {
              ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
            } catch (err) {
              clearTimeout(timer);
              pending.delete(id);
              rej(err);
            }
          });
        },
        on(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        waitFor(method, { sessionId = null, timeoutMs: t = 10_000 } = {}) {
          return new Promise((res, rej) => {
            const waiter = { timer: null, reject: rej };
            const off = api.on((m, params, sid) => {
              if (m !== method || (sessionId && sid !== sessionId)) return;
              clearTimeout(waiter.timer);
              waiters.delete(waiter);
              off();
              res(params);
            });
            waiter.timer = setTimeout(() => {
              waiters.delete(waiter);
              off();
              rej(captureError(`Timed out waiting for ${method}`, 'ETIMEDOUT'));
            }, Math.max(50, t));
            waiters.add(waiter);
          });
        },
        close() {
          closed = true;
          failAll(captureError('DevTools connection closed', 'ECLOSED'));
          for (const w of waiters) {
            clearTimeout(w.timer);
            w.reject(captureError('DevTools connection closed', 'ECLOSED'));
          }
          waiters.clear();
          listeners.clear();
          try { ws.close(); } catch {}
        },
      };
      resolve(api);
    });
  });
}
// ---------------------------------------------------------------------------
// Browser lifecycle
// ---------------------------------------------------------------------------

export function browserLaunchArgs(userDataDir) {
  return [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication',
    '--mute-audio',
    '--no-pings',
    '--password-store=basic',
    '--use-mock-keychain',
    'about:blank',
  ];
}

/** DevTools ws:// URL from stderr (`DevTools listening on ws://…`), else DevToolsActivePort + /json/version. */
export function waitForDevTools(child, userDataDir, deadline) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    let done = false;
    let probing = false;
    const finish = (err, url) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(url);
    };
    child.stderr?.on('data', (chunk) => {
      if (done) return; // keep draining so a full pipe never stalls the browser
      stderr += chunk.toString('utf8');
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-32 * 1024);
      const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) finish(null, m[1]);
    });
    child.once('error', (err) => finish(captureError(`Browser failed to start: ${err.message}`, 'ELAUNCH')));
    child.once('exit', (code) => finish(captureError(`Browser exited early (code ${code}) ${stderr.trim().split('\n').slice(-2).join(' ')}`.trim(), 'ELAUNCH')));
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    const poll = setInterval(async () => {
      if (done || probing) return;
      let port = 0;
      try { port = Number(fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]); } catch {}
      if (!port) return;
      probing = true;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
        const info = await res.json();
        if (info?.webSocketDebuggerUrl) finish(null, info.webSocketDebuggerUrl);
      } catch {
        // Not ready yet; keep polling until the deadline.
      } finally {
        probing = false;
      }
    }, 120);
    const timer = setTimeout(() => finish(captureError('Timed out waiting for the browser DevTools endpoint', 'ETIMEDOUT')), Math.max(100, deadline - Date.now()));
  });
}

function waitExit(child, ms) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    child.once('exit', () => {
      clearTimeout(t);
      resolve(true);
    });
  });
}

/** Kill the whole browser tree (`taskkill /pid <pid> /T /F` on Windows) and wait for the main process. */
export async function killBrowserTree(child) {
  if (!child || !child.pid) return true;
  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      } catch {}
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      try { child.kill('SIGKILL'); } catch {}
    }
  }
  let exited = await waitExit(child, 4000);
  if (!exited) {
    try { child.kill('SIGKILL'); } catch {}
    exited = await waitExit(child, 1500);
  }
  return exited;
}

/** Windows keeps profile files locked for a beat after the tree dies; retry until the dir is gone. */
async function removeDirHard(dir) {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
    if (!fs.existsSync(dir)) return true;
    await sleep(150);
  }
  return !fs.existsSync(dir);
}

/** Resolve the target host and insist every address is loopback / private Tailscale (DNS-rebinding guard). */
async function assertResolvesPrivate(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  let addrs;
  try {
    addrs = await dns.promises.lookup(host, { all: true });
  } catch (err) {
    throw captureError(`Preview host ${hostname} did not resolve: ${err.code || err.message}`, 'ERESOLVE');
  }
  if (!addrs.length || !addrs.every((a) => isAllowedPreviewAddress(a.address))) {
    throw captureError(`Preview host ${hostname} resolved to a non-private address`, 'EPREVIEWBLOCKED');
  }
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

export function normalizeCaptureViewport(v) {
  const width = Math.round(Number(v?.width));
  const height = Math.round(Number(v?.height));
  return {
    width: Number.isFinite(width) && width >= 200 && width <= 3840 ? width : DEFAULT_CAPTURE_VIEWPORT.width,
    height: Number.isFinite(height) && height >= 200 && height <= 4320 ? height : DEFAULT_CAPTURE_VIEWPORT.height,
  };
}

/**
 * Capture a clean 2x "before" shot, a 2x annotated shot, and up to 6 per-mark 2x close-ups of a live
 * loopback / Tailscale page in a throwaway headless Chrome/Edge.
 *
 * Resolves `{ ok, url, finalUrl, beforePng, annotatedPng, crops: [{ num, kind, buffer, clip }], skipped,
 * viewport, scroll, browser: { bin, pid }, userDataDir, durationMs, cleanup }`. Rejects with a coded Error
 * (`EPREVIEWBLOCKED`, `ERESOLVE`, `EOFFLINE`, `ENOBROWSER`, `ELAUNCH`, `ENAVIGATE`, `ETIMEDOUT`, …).
 * The browser tree is killed and the temp profile removed in `finally` either way.
 */
export async function captureAnnotatedPreview({
  url,
  viewport = DEFAULT_CAPTURE_VIEWPORT,
  scrollX = 0,
  scrollY = 0,
  marks = [],
  timeoutMs = 15000,
  browserBin = null,
  env = process.env,
  tempRoot = os.tmpdir(),
  maxCrops = MAX_CROPS,
  cropScale = 2,
  probe = true,
  settleMs = SETTLE_MS,
} = {}) {
  const v = validatePreviewUrl(url);
  if (!v.ok) throw Object.assign(captureError(v.error, 'EPREVIEWBLOCKED'), { status: v.status });
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(1000, Number(timeoutMs) || 15000);
  const left = () => Math.max(50, deadline - Date.now());

  await assertResolvesPrivate(v.hostname);
  if (probe) {
    const alive = await probeUrl(v.href, { timeoutMs: Math.min(2500, left()) });
    if (!alive.alive) throw captureError(`Preview target ${v.origin} is not responding (${alive.error || 'offline'})`, 'EOFFLINE');
  }
  const bin = browserBin || findBrowserBinary({ env });
  if (!bin) throw captureError('No Chrome or Edge install found (set FLOOR_BROWSER_BIN)', 'ENOBROWSER');

  const vp = normalizeCaptureViewport(viewport);
  const geoms = (Array.isArray(marks) ? marks : []).map((m, i) => markGeometry(m, i)).filter(Boolean);
  fs.mkdirSync(tempRoot, { recursive: true });
  const userDataDir = fs.mkdtempSync(path.join(tempRoot, TEMP_PREFIX));
  const cleanup = { killed: false, tempDirRemoved: false };
  let child = null;
  let cdp = null;
  try {
    child = spawn(bin, browserLaunchArgs(userDataDir), {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    child.on('error', () => {});
    const wsUrl = await waitForDevTools(child, userDataDir, deadline);
    cdp = await connectCdp(wsUrl, { timeoutMs: Math.min(5000, left()) });
    const send = (method, params = {}, sessionId = null) => cdp.send(method, params, { sessionId, timeoutMs: left() });

    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params = {}) => send(method, params, sessionId);
    const evaluate = async (expression, { awaitPromise = false } = {}) => {
      const r = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
      if (r.exceptionDetails) {
        throw captureError(`In-page script failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`, 'EEVAL');
      }
      return r.result?.value;
    };

    // Documents (top frame, iframes, redirects) may only ever load allowed preview hosts.
    const blocked = [];
    cdp.on((method, params, sid) => {
      if (method !== 'Fetch.requestPaused' || sid !== sessionId) return;
      const ok = validatePreviewUrl(params.request?.url).ok;
      if (!ok) blocked.push(params.request?.url);
      const cmd = ok
        ? page('Fetch.continueRequest', { requestId: params.requestId })
        : page('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' });
      cmd.catch(() => {});
    });
    await page('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
    await page('Page.enable');
    await page('Runtime.enable');
    await page('Page.setBypassCSP', { enabled: true }).catch(() => {});
    await page('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
      mobile: vp.width <= 500,
    });

    const loaded = cdp.waitFor('Page.loadEventFired', { sessionId, timeoutMs: left() }).catch(() => null);
    const nav = await page('Page.navigate', { url: v.href });
    if (nav.errorText) {
      throw captureError(`Navigation failed: ${nav.errorText}${blocked.length ? ` (blocked ${blocked[0]})` : ''}`, 'ENAVIGATE');
    }
    // A page whose load never fires (hung subresource) still gets captured as-is before the budget runs out.
    let capTimer = null;
    await Promise.race([loaded, new Promise((r) => { capTimer = setTimeout(r, Math.max(500, Math.min(left() - 3000, 10_000))); })]);
    clearTimeout(capTimer);
    await evaluate(
      '(document.fonts && document.fonts.ready ? Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1200))]) : Promise.resolve()).then(() => true)',
      { awaitPromise: true },
    ).catch(() => null);
    await sleep(Math.min(settleMs, left()));

    const finalUrl = await evaluate('location.href');
    if (!validatePreviewUrl(finalUrl).ok) throw captureError(`Preview navigated off-box to ${finalUrl}`, 'EPREVIEWBLOCKED');

    const scrollTo = async (x, y) => {
      const pos = await evaluate(
        `(() => { window.scrollTo(${Math.max(0, Math.round(x))}, ${Math.max(0, Math.round(y))}); ` +
        'return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => ' +
        'r({ x: window.scrollX, y: window.scrollY, w: window.innerWidth, h: window.innerHeight })))); })()',
        { awaitPromise: true },
      );
      return { scrollX: pos.x, scrollY: pos.y, width: pos.w || vp.width, height: pos.h || vp.height };
    };
    const overlaySrc = drawOverlayInPage.toString();
    const paintOverlay = async (view) => {
      const spec = geoms.length ? overlaySpec(geoms, view) : null;
      await evaluate(
        `(${overlaySrc})(${JSON.stringify(spec)}, ${JSON.stringify(OVERLAY_ID)}); ` +
        'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
        { awaitPromise: true },
      );
    };
    const shoot = async (clip = null) => {
      const r = await page('Page.captureScreenshot', { format: 'png', ...(clip ? { clip } : {}) });
      const buf = Buffer.from(r.data || '', 'base64');
      if (!isPng(buf)) throw captureError('Browser returned an empty or non-PNG screenshot', 'ESHOT');
      return buf;
    };

    let view = await scrollTo(scrollX, scrollY);
    const startView = view;

    // 1. Clean "before" (no ink yet).
    const beforePng = await shoot();
    // 2. Annotated full viewport.
    await paintOverlay(view);
    const annotatedPng = await shoot();
    // 3. Per-mark close-ups; a mark outside the viewport is scrolled into view (ink is re-laid for the new scroll).
    const crops = [];
    const skipped = [];
    for (const g of geoms) {
      if (crops.length >= maxCrops) {
        skipped.push({ num: g.num, reason: 'crop limit' });
        continue;
      }
      if (left() < 700) {
        skipped.push({ num: g.num, reason: 'time budget' });
        continue;
      }
      let rect = computeCropRect(g.bbox, view);
      if (!rect) {
        const c = centerOf(g.bbox);
        view = await scrollTo(c.x - view.width / 2, c.y - view.height / 2);
        await paintOverlay(view);
        rect = computeCropRect(g.bbox, view);
      }
      if (!rect) {
        skipped.push({ num: g.num, reason: 'outside page' });
        continue;
      }
      const edge = Math.max(rect.width, rect.height) * DEVICE_SCALE_FACTOR;
      const scale = r1(Math.max(1, Math.min(cropScale, MAX_CROP_EDGE_PX / edge)));
      const clip = { ...rect, scale };
      crops.push({ num: g.num, kind: g.kind, buffer: await shoot(clip), clip });
    }

    return {
      ok: true,
      url: v.href,
      finalUrl,
      beforePng,
      annotatedPng,
      crops,
      skipped,
      viewport: { ...vp, deviceScaleFactor: DEVICE_SCALE_FACTOR, mobile: vp.width <= 500 },
      scroll: { x: startView.scrollX, y: startView.scrollY },
      browser: { bin, pid: child.pid },
      userDataDir,
      durationMs: Date.now() - startedAt,
      cleanup,
    };
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    if (child) cleanup.killed = await killBrowserTree(child);
    cleanup.tempDirRemoved = await removeDirHard(userDataDir);
  }
}
