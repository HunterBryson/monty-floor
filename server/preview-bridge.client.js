/*
 * Monty's Floor — Preview Bridge.
 * Injected (via <script src="/__preview-bridge.js?target=...">) at the top of every proxied preview page.
 *
 *  1. Path shim: keeps root-relative fetch/XHR/EventSource/history/window.open/sendBeacon URLs inside
 *     /__preview/<targetId>/ and stubs service-worker registration.
 *  2. DOM telemetry: inspectPoint / inspectRect -> selector, text, TextQuoteSelector, rects, styles.
 *  3. Pen physics: S-Pen always marks (even in browse: tap = pin, drag = box); fingers + mouse browse
 *     natively and are never intercepted in browse; `mark` / `arrow` toggles hand them the same gesture.
 *  4. Anchors: streams element-anchored rects on scroll/resize so studio marks stay glued to HTML.
 *
 * Talks to the parent studio (same origin) with window.postMessage. No dependencies; plain browser JS.
 */
(function () {
  'use strict';
  var CONFIG = /*__FLOOR_PREVIEW_CONFIG__*/{};
  if (window.__floorPreviewBridge) return;

  var VERSION = 1;
  var HOME = location.origin;
  var PREFIX_RE = /^\/__preview\/([a-z0-9][a-z0-9-]{0,63})(\/|$)/;
  var INTERACTIVE = 'a,button,label,summary,select,textarea,input,[role="button"],[role="link"],[role="tab"],[role="menuitem"]';
  var STYLE_KEYS = ['fontSize', 'fontWeight', 'color', 'backgroundColor', 'padding', 'borderRadius', 'display', 'fontFamily', 'margin'];
  // Unified gesture: `mark` (tap = pin, drag = box) + `arrow`. Legacy draw/circle/pin/box configs map to `mark`.
  var MODES = { browse: 'browse', mark: 'mark', arrow: 'arrow', draw: 'mark', circle: 'mark', pin: 'mark', box: 'mark' };
  var COLORS = { lime: 1, red: 1, green: 1 };
  var TAP_SLOP = 14; // screen px: travel below this is a tap (pin), at or above it a drag (box)
  var STALE_STROKE_MS = 1500;

  var targetId = CONFIG.targetId || (function () {
    try {
      var s = document.currentScript && document.currentScript.src;
      if (s) {
        var t = new URL(s, location.href).searchParams.get('target');
        if (t) return t;
      }
    } catch (e) {}
    var m = location.pathname.match(PREFIX_RE);
    return m ? m[1] : '';
  })();
  var PREFIX = targetId ? '/__preview/' + targetId : '';
  var UPSTREAM = CONFIG.origin || '';
  var parentWin = window.parent && window.parent !== window ? window.parent : null;
  var raf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : function (fn) { return setTimeout(fn, 16); };
  var slice = Array.prototype.slice;

  // -------------------------------------------------------------------------
  // 1. Path-rewrite shim
  // -------------------------------------------------------------------------

  function toProxy(input) {
    if (!PREFIX || input === null || input === undefined) return input;
    var s = typeof input === 'string' ? input : String(input);
    if (!s || s.charAt(0) === '#' || /^(data|blob|javascript|about|mailto|tel|ws|wss|file):/i.test(s)) return input;
    var abs;
    try { abs = new URL(s, document.baseURI || location.href); } catch (e) { return input; }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return input;
    var rest = abs.pathname + abs.search + abs.hash;
    if (abs.origin === HOME) {
      if (abs.pathname === '/__preview-bridge.js' || abs.pathname === '/__preview' || abs.pathname.indexOf('/__preview/') === 0) return input;
      return PREFIX + rest;
    }
    if (UPSTREAM && abs.origin === UPSTREAM) return PREFIX + rest;
    return input;
  }

  /** Inverse: the upstream URL a proxied page URL stands for (for telemetry / agents). */
  function toUpstream(href) {
    try {
      var u = new URL(href || location.href, location.href);
      var m = u.pathname.match(PREFIX_RE);
      if (!m) return u.href;
      var route = u.pathname.slice(('/__preview/' + m[1]).length) || '/';
      return (UPSTREAM || '') + route + u.search + u.hash;
    } catch (e) {
      return String(href || '');
    }
  }

  function currentRoute() {
    var path = location.pathname;
    if (PREFIX && path.indexOf(PREFIX) === 0) path = path.slice(PREFIX.length) || '/';
    return path + location.search + location.hash;
  }

  try {
    var origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input, init) {
        try {
          if (typeof input === 'string' || (typeof URL !== 'undefined' && input instanceof URL)) {
            input = toProxy(String(input));
          } else if (input && typeof input.url === 'string') {
            var nu = toProxy(input.url);
            if (nu !== input.url && typeof Request === 'function') input = new Request(nu, input);
          }
        } catch (e) {}
        return origFetch.call(window, input, init);
      };
    }
  } catch (e) {}

  try {
    var XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype && typeof XHR.prototype.open === 'function') {
      var origOpen = XHR.prototype.open;
      XHR.prototype.open = function (method, url) {
        var args = slice.call(arguments);
        try { if (args.length > 1) args[1] = toProxy(url); } catch (e) {}
        return origOpen.apply(this, args);
      };
    }
  } catch (e) {}

  try {
    var OrigES = window.EventSource;
    if (typeof OrigES === 'function') {
      var ProxiedEventSource = function EventSource(url, cfg) {
        return new OrigES(toProxy(url), cfg);
      };
      ProxiedEventSource.prototype = OrigES.prototype;
      ProxiedEventSource.CONNECTING = 0;
      ProxiedEventSource.OPEN = 1;
      ProxiedEventSource.CLOSED = 2;
      window.EventSource = ProxiedEventSource;
    }
  } catch (e) {}

  try {
    ['pushState', 'replaceState'].forEach(function (name) {
      var orig = window.history && window.history[name];
      if (typeof orig !== 'function') return;
      window.history[name] = function () {
        var args = slice.call(arguments);
        if (args.length > 2 && args[2] !== null && args[2] !== undefined) {
          try { args[2] = toProxy(args[2]); } catch (e) {}
        }
        var result = orig.apply(this, args);
        scheduleReady(name);
        return result;
      };
    });
  } catch (e) {}

  try {
    var origWinOpen = window.open;
    if (typeof origWinOpen === 'function') {
      window.open = function () {
        var args = slice.call(arguments);
        if (args.length && args[0] !== null && args[0] !== undefined) args[0] = toProxy(args[0]);
        return origWinOpen.apply(window, args);
      };
    }
    if (navigator.sendBeacon) {
      var origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (url, data) { return origBeacon(toProxy(url), data); };
    }
  } catch (e) {}

  // Preview service workers must never claim Monty's Floor: registration is a harmless no-op.
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      var noop = function () {};
      var fakeRegistration = {
        scope: HOME + (PREFIX || '') + '/',
        active: null,
        installing: null,
        waiting: null,
        navigationPreload: null,
        update: function () { return Promise.resolve(); },
        unregister: function () { return Promise.resolve(true); },
        addEventListener: noop,
        removeEventListener: noop,
      };
      navigator.serviceWorker.register = function () { return Promise.resolve(fakeRegistration); };
    }
  } catch (e) {}

  // -------------------------------------------------------------------------
  // 2. DOM & CSS telemetry
  // -------------------------------------------------------------------------

  function norm(s) { return String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim(); }
  function r1(n) { return Math.round((Number(n) || 0) * 10) / 10; }
  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
  function scrollXY() {
    return {
      x: window.scrollX !== undefined ? window.scrollX : (window.pageXOffset || 0),
      y: window.scrollY !== undefined ? window.scrollY : (window.pageYOffset || 0),
    };
  }
  function docSize() {
    var de = document.documentElement || {};
    var b = document.body || {};
    return {
      width: Math.max(de.scrollWidth || 0, b.scrollWidth || 0),
      height: Math.max(de.scrollHeight || 0, b.scrollHeight || 0),
    };
  }
  function esc(s) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(s);
    return String(s).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  }
  function classesOf(el) {
    var c = el.getAttribute ? el.getAttribute('class') : '';
    return norm(c).split(' ').filter(Boolean);
  }
  function goodClass(c) {
    return /^[a-zA-Z_][a-zA-Z0-9_-]{0,40}$/.test(c) &&
      !/^(is-|has-)?(active|hover|focus|focused|selected|open|visible|hidden|show|disabled)$/.test(c) &&
      !/\d{4,}/.test(c) &&
      !/^(css|sc|jsx|svelte|emotion)-/.test(c);
  }
  function goodId(id) { return /^[A-Za-z][\w-]{0,60}$/.test(id) && !/\d{5,}/.test(id); }
  function isUnique(sel, el) {
    try {
      var list = document.querySelectorAll(sel);
      return list.length === 1 && list[0] === el;
    } catch (e) {
      return false;
    }
  }
  function segment(el) {
    var tag = el.tagName.toLowerCase();
    var seg = tag + classesOf(el).filter(goodClass).slice(0, 2).map(function (c) { return '.' + esc(c); }).join('');
    var parent = el.parentElement;
    if (parent) {
      var same = 0;
      var idx = 0;
      for (var c = parent.firstElementChild; c; c = c.nextElementSibling) {
        if (c.tagName === el.tagName) {
          same += 1;
          if (c === el) idx = same;
        }
      }
      if (same > 1) seg += ':nth-of-type(' + idx + ')';
    }
    return seg;
  }

  /** `#id`, else `tag.class1.class2:nth-of-type(n)` segments up to 4 parent levels (shortest unique wins). */
  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && goodId(el.id) && isUnique('#' + esc(el.id), el)) return '#' + esc(el.id);
    var parts = [];
    var cur = el;
    var levels = 0;
    while (cur && cur.nodeType === 1) {
      var tag = cur.tagName.toLowerCase();
      if (cur !== el && cur.id && goodId(cur.id) && isUnique('#' + esc(cur.id), cur)) {
        parts.unshift('#' + esc(cur.id));
        break;
      }
      if (tag === 'html' || tag === 'body') {
        parts.unshift(tag);
        break;
      }
      parts.unshift(segment(cur));
      if (isUnique(parts.join(' > '), el)) return parts.join(' > ');
      if (levels >= 4) break;
      cur = cur.parentElement;
      levels += 1;
    }
    return parts.join(' > ');
  }

  /** Marks use innerText (block boundaries become spaces: "Day 2 Some text Book 2"); hover stays on cheap textContent. */
  function textOf(el, light) {
    var raw = '';
    if (!light && typeof el.innerText === 'string') {
      try { raw = el.innerText; } catch (e) { raw = ''; }
    }
    if (!raw) raw = el.textContent || '';
    if (raw.length > 4000) raw = raw.slice(0, 4000);
    var t = norm(raw);
    if (!t && el.getAttribute) {
      t = norm(el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder') || el.value || '');
    }
    return t;
  }

  var SKIP_TEXT_PARENTS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  function contextText(el, dir, limit) {
    if (!document.body || !document.createTreeWalker) return '';
    var walker;
    try { walker = document.createTreeWalker(document.body, 4 /* NodeFilter.SHOW_TEXT */); } catch (e) { return ''; }
    walker.currentNode = el;
    var out = '';
    var guard = 0;
    var node;
    while (out.length < limit * 2 && guard < 400) {
      guard += 1;
      node = dir < 0 ? walker.previousNode() : walker.nextNode();
      if (!node) break;
      if (el.contains && el.contains(node)) continue;
      if (node.parentNode && SKIP_TEXT_PARENTS[node.parentNode.nodeName]) continue;
      out = dir < 0 ? (node.nodeValue || '') + ' ' + out : out + ' ' + (node.nodeValue || '');
    }
    out = norm(out);
    return dir < 0 ? out.slice(-limit) : out.slice(0, limit);
  }

  function textQuote(el, text) {
    return { type: 'TextQuoteSelector', exact: text.slice(0, 160), prefix: contextText(el, -1, 32), suffix: contextText(el, 1, 32) };
  }

  function stylesOf(el) {
    var cs;
    try { cs = window.getComputedStyle(el); } catch (e) { return {}; }
    var out = {};
    if (!cs) return out;
    STYLE_KEYS.forEach(function (k) {
      var v = cs[k];
      if (v) out[k] = String(v).slice(0, 80);
    });
    return out;
  }

  function rectsOf(el) {
    var r = el.getBoundingClientRect();
    var s = scrollXY();
    return {
      rect: { left: r1(r.left), top: r1(r.top), width: r1(r.width), height: r1(r.height) },
      pageRect: { left: r1(r.left + s.x), top: r1(r.top + s.y), width: r1(r.width), height: r1(r.height) },
    };
  }

  var describeCache = { el: null, base: null };
  function describe(el, opts) {
    if (!el || el.nodeType !== 1) return null;
    var light = Boolean(opts && opts.light);
    var base;
    if (light && describeCache.el === el && describeCache.base) {
      base = describeCache.base;
    } else {
      var text = textOf(el, light);
      base = {
        selector: buildSelector(el),
        tag: el.tagName.toLowerCase(),
        id: el.id || '',
        classes: classesOf(el).slice(0, 6),
        text: text.slice(0, 80),
        fullText: text,
        styles: stylesOf(el),
        role: (el.getAttribute && el.getAttribute('role')) || '',
        href: (el.getAttribute && el.getAttribute('href')) || '',
      };
      describeCache = { el: el, base: base };
    }
    var rects = rectsOf(el);
    var out = {
      selector: base.selector,
      tag: base.tag,
      id: base.id,
      classes: base.classes,
      text: base.text,
      rect: rects.rect,
      pageRect: rects.pageRect,
      styles: base.styles,
    };
    if (base.role) out.role = base.role;
    if (base.href) {
      try {
        out.href = base.href.charAt(0) === '#' ? base.href : toUpstream(new URL(base.href, document.baseURI || location.href).href);
      } catch (e) {
        out.href = base.href;
      }
    }
    if (!light) out.quote = textQuote(el, base.fullText);
    return out;
  }

  function elementAt(x, y) {
    try {
      var vw = window.innerWidth || 1;
      var vh = window.innerHeight || 1;
      return document.elementFromPoint(clamp(x, 0, vw - 1), clamp(y, 0, vh - 1));
    } catch (e) {
      return null;
    }
  }

  /** Climb out of SVG internals and up to a nearby interactive ancestor (<= 3 levels). */
  function meaningful(el) {
    if (!el) return el;
    if (el.ownerSVGElement) {
      var svg = el.ownerSVGElement;
      while (svg.ownerSVGElement) svg = svg.ownerSVGElement;
      el = svg;
    }
    var cur = el;
    for (var i = 0; i <= 3 && cur && cur.nodeType === 1; i += 1) {
      try { if (cur.matches && cur.matches(INTERACTIVE)) return cur; } catch (e) {}
      cur = cur.parentElement;
    }
    return el;
  }

  function inspectPoint(clientX, clientY, opts) {
    var el = elementAt(clientX, clientY);
    if (!el) return null;
    return describe(meaningful(el), opts);
  }

  function commonAncestor(list) {
    if (!list.length) return null;
    var anc = list[0];
    for (var i = 1; i < list.length && anc; i += 1) {
      while (anc && !(anc === list[i] || (anc.contains && anc.contains(list[i])))) anc = anc.parentElement;
    }
    return anc;
  }

  /** Tightest element covering a circled/boxed region (viewport coordinates). */
  function inspectRect(x1, y1, x2, y2, opts) {
    var l = Math.min(x1, x2);
    var r = Math.max(x1, x2);
    var t = Math.min(y1, y2);
    var b = Math.max(y1, y2);
    var w = r - l;
    var h = b - t;
    if (w < 6 && h < 6) return inspectPoint((l + r) / 2, (t + b) / 2, opts);
    var center = elementAt((l + r) / 2, (t + b) / 2);
    if (!center) return null;
    var hits = [];
    [0.25, 0.5, 0.75].forEach(function (fx) {
      [0.25, 0.5, 0.75].forEach(function (fy) {
        var e = elementAt(l + w * fx, t + h * fy);
        if (e) hits.push(e);
      });
    });
    var slackX = Math.max(12, w * 0.2);
    var slackY = Math.max(12, h * 0.2);
    var root = document.documentElement;
    var body = document.body;
    function fits(e) {
      var rr = e.getBoundingClientRect();
      return rr.width > 0 && rr.height > 0 && rr.left >= l - slackX && rr.right <= r + slackX && rr.top >= t - slackY && rr.bottom <= b + slackY;
    }
    var best = null;
    for (var e = center; e && e !== body && e !== root; e = e.parentElement) {
      if (fits(e)) best = e;
      else if (best) break;
    }
    var lca = commonAncestor(hits);
    if (lca && lca !== body && lca !== root && fits(lca) && (!best || (lca.contains && lca.contains(best)))) best = lca;
    var d = describe(best || meaningful(center), opts);
    if (d) d.region = { left: r1(l), top: r1(t), width: r1(w), height: r1(h) };
    return d;
  }

  // -------------------------------------------------------------------------
  // Messaging
  // -------------------------------------------------------------------------

  function post(msg) {
    if (!parentWin) return;
    msg.targetId = targetId;
    try { parentWin.postMessage(msg, HOME); } catch (e) {}
  }

  function readyPayload(reason) {
    var size = docSize();
    return {
      type: 'preview:ready',
      reason: reason || 'load',
      version: VERSION,
      pageUrl: location.href,
      upstreamUrl: toUpstream(location.href),
      route: currentRoute(),
      title: document.title || '',
      docWidth: size.width,
      docHeight: size.height,
      innerWidth: window.innerWidth || 0,
      innerHeight: window.innerHeight || 0,
      mode: state.mode,
    };
  }

  var readyTimer = 0;
  function scheduleReady(reason) {
    if (readyTimer) clearTimeout(readyTimer);
    readyTimer = setTimeout(function () {
      readyTimer = 0;
      describeCache = { el: null, base: null };
      anchors.forEach(function (a) { a.el = null; a.missAt = 0; });
      post(readyPayload(reason));
      scheduleAnchors();
    }, 0);
  }

  // -------------------------------------------------------------------------
  // 3. Pen / finger / mouse physics
  // -------------------------------------------------------------------------

  var state = { mode: 'browse', color: 'lime', scale: 1 };
  var stroke = null;
  var suppressClickUntil = 0;
  var hoverPt = null;
  var hoverRaf = 0;
  var hoverActive = false;
  var inkStyle = null;
  var rootEl = document.documentElement;
  var origTouchAction = rootEl && rootEl.style ? rootEl.style.touchAction || '' : '';

  function now() { return Date.now(); }

  // Travel threshold in iframe px: 14 *screen* px, however far the studio scaled the 1440/412 viewport down.
  function tapSlop() { return TAP_SLOP / (state.scale > 0 ? state.scale : 1); }

  // `browse` ALWAYS restores the page's own touch-action (native 60fps scroll / pinch / link taps) and removes
  // the ink class. Only an explicit `mark` / `arrow` toggle turns fingers + mouse into ink.
  function applyMode() {
    var drawing = state.mode !== 'browse';
    if (rootEl && rootEl.style) rootEl.style.touchAction = drawing ? 'none' : origTouchAction;
    try {
      if (!inkStyle && document.createElement) {
        inkStyle = document.createElement('style');
        inkStyle.setAttribute('data-floor-preview', 'ink');
        inkStyle.textContent = 'html.__floor-ink, html.__floor-ink * { touch-action: none !important; user-select: none !important; -webkit-user-select: none !important; -webkit-touch-callout: none !important; cursor: crosshair !important; }';
        (document.head || rootEl).appendChild(inkStyle);
      }
      if (rootEl && rootEl.classList) rootEl.classList.toggle('__floor-ink', drawing);
    } catch (e) {}
  }

  function pointInfo(e) {
    var s = scrollXY();
    return {
      x: r1(e.clientX),
      y: r1(e.clientY),
      pageX: r1(e.clientX + s.x),
      pageY: r1(e.clientY + s.y),
      scrollX: r1(s.x),
      scrollY: r1(s.y),
      pressure: typeof e.pressure === 'number' ? Math.round(e.pressure * 1000) / 1000 : 0.5,
      t: now(),
    };
  }

  function assign(target, src) {
    for (var k in src) if (Object.prototype.hasOwnProperty.call(src, k)) target[k] = src[k];
    return target;
  }

  function swallow(e) {
    if (e.cancelable !== false && e.preventDefault) e.preventDefault();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    else if (e.stopPropagation) e.stopPropagation();
  }

  function clearHover() {
    hoverPt = null;
    if (hoverActive) {
      hoverActive = false;
      post({ type: 'preview:hover', rect: null, dom: null });
    }
  }

  function scheduleHover() {
    if (hoverRaf) return;
    hoverRaf = raf(function () {
      hoverRaf = 0;
      if (!hoverPt || stroke) return;
      var dom = inspectPoint(hoverPt.x, hoverPt.y, { light: true });
      hoverActive = true;
      post({ type: 'preview:hover', x: hoverPt.x, y: hoverPt.y, pointerType: hoverPt.pointerType, rect: dom ? dom.rect : null, dom: dom });
    });
  }

  function flushMoves() {
    if (!stroke || !stroke.pending.length) return;
    var pts = stroke.pending;
    stroke.pending = [];
    var last = pts[pts.length - 1];
    // A box only needs its live corner; arrows keep the whole hand-drawn path.
    post(assign({ type: 'preview:draw_move', tool: stroke.tool, color: state.color, pointerType: stroke.pointerType, points: stroke.tool === 'arrow' ? pts : [last] }, last));
  }

  var moveRaf = 0;
  function scheduleFlush() {
    if (moveRaf) return;
    moveRaf = raf(function () {
      moveRaf = 0;
      flushMoves();
    });
  }

  // Does this event belong to the live stroke? pointerIds get reused across pen/touch on Android Chrome.
  function ownsStroke(e) {
    return Boolean(stroke) && e.pointerId === stroke.pointerId && (e.pointerType || 'mouse') === stroke.pointerType;
  }

  // A stroke whose pointerup never arrived (focus jumped to the studio note card, the pen left the frame...)
  // must never hijack the next finger: finish it where the pen last was, without touching the new event.
  function recoverStaleStroke() {
    if (!stroke) return;
    endStroke({ clientX: stroke.lastX, clientY: stroke.lastY, pressure: 0, target: rootEl }, false);
  }

  function onPointerDown(e) {
    var pt = e.pointerType || 'mouse';
    var isPen = pt === 'pen';
    if (!isPen && state.mode === 'browse') {
      // Fingers + mouse browse natively at full speed: never preventDefault, never stopPropagation.
      if (stroke && stroke.pointerType !== pt && now() - stroke.lastT > STALE_STROKE_MS) recoverStaleStroke();
      return;
    }
    if (pt === 'mouse' && e.button > 0) return;
    if (!isPen && e.isPrimary === false) return;
    swallow(e);
    suppressClickUntil = now() + 700;
    if (stroke) recoverStaleStroke();
    clearHover();
    var tool = state.mode === 'arrow' ? 'arrow' : 'mark';
    var p = pointInfo(e);
    var dom = inspectPoint(e.clientX, e.clientY);
    stroke = {
      pointerId: e.pointerId,
      tool: tool,
      pointerType: pt,
      startDom: dom,
      start: p,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      lastT: now(),
      pending: [],
    };
    try {
      var cap = rootEl && rootEl.setPointerCapture ? rootEl : e.target;
      if (cap && cap.setPointerCapture) cap.setPointerCapture(e.pointerId);
    } catch (err) {}
    var msg = assign({ type: 'preview:draw_start', tool: tool, color: state.color, pointerType: pt, route: currentRoute(), pageUrl: location.href, dom: dom, slop: r1(tapSlop()) }, p);
    if (tool === 'arrow') msg.startDom = dom;
    post(msg);
  }

  function onPointerMove(e) {
    var pt = e.pointerType || 'mouse';
    var buttons = e.buttons || 0;
    if (ownsStroke(e)) {
      if (buttons === 0 && pt !== 'touch') {
        // Pen hovering again / mouse released: the up event was lost. Close the stroke cleanly.
        recoverStaleStroke();
      } else {
        swallow(e);
        var evs = null;
        try { evs = e.getCoalescedEvents ? e.getCoalescedEvents() : null; } catch (err) {}
        if (!evs || !evs.length) evs = [e];
        for (var i = 0; i < evs.length; i += 1) stroke.pending.push(pointInfo(evs[i]));
        stroke.lastX = e.clientX;
        stroke.lastY = e.clientY;
        stroke.lastT = now();
        scheduleFlush();
        return;
      }
    }
    if ((pt === 'pen' && buttons === 0) || (pt === 'mouse' && buttons === 0 && state.mode !== 'browse')) {
      hoverPt = { x: e.clientX, y: e.clientY, pointerType: pt };
      scheduleHover();
    } else if (hoverActive && pt === 'mouse' && state.mode === 'browse') {
      clearHover();
    }
  }

  // Tap (< 14 screen px travel) -> `preview:pin`; drag -> `preview:draw_end` box (or arrow) with DOM telemetry.
  function endStroke(e, cancelled) {
    var s = stroke;
    stroke = null;
    if (!s) return;
    try {
      var cap = rootEl && rootEl.releasePointerCapture ? rootEl : e.target;
      if (cap && cap.releasePointerCapture && s.pointerId !== undefined) cap.releasePointerCapture(s.pointerId);
    } catch (err) {}
    if (s.pending.length) {
      stroke = s;
      flushMoves();
      stroke = null;
    }
    var p = pointInfo(e);
    var travel = Math.hypot(e.clientX - s.startX, e.clientY - s.startY);
    var base = { pointerType: s.pointerType, color: state.color, route: currentRoute(), pageUrl: location.href, travel: r1(travel) };
    if (cancelled) {
      post(assign(assign({ type: 'preview:draw_end', tool: s.tool, cancelled: true }, base), p));
      return;
    }
    if (s.tool === 'mark' && travel < tapSlop()) {
      post(assign(assign({ type: 'preview:pin', tool: 'mark', kind: 'pin', dom: s.startDom }, base), s.start));
      return;
    }
    var sc = scrollXY();
    var pl = Math.min(s.start.pageX, p.pageX);
    var ptop = Math.min(s.start.pageY, p.pageY);
    var pageRect = { left: r1(pl), top: r1(ptop), width: r1(Math.abs(p.pageX - s.start.pageX)), height: r1(Math.abs(p.pageY - s.start.pageY)) };
    var rect = { left: r1(pl - sc.x), top: r1(ptop - sc.y), width: pageRect.width, height: pageRect.height };
    var msg = assign(assign({
      type: 'preview:draw_end',
      tool: s.tool,
      kind: s.tool === 'arrow' ? 'arrow' : 'box',
      cancelled: false,
      rect: rect,
      pageRect: pageRect,
      bbox: rect,
      pageBbox: pageRect,
      start: s.start,
    }, base), p);
    msg.startDom = s.startDom;
    if (s.tool === 'arrow') {
      msg.endDom = inspectPoint(e.clientX, e.clientY);
      msg.dom = s.startDom;
    } else {
      msg.dom = inspectRect(rect.left, rect.top, rect.left + rect.width, rect.top + rect.height) || s.startDom;
    }
    post(msg);
  }

  function onPointerUp(e) {
    if (!ownsStroke(e)) return;
    swallow(e);
    suppressClickUntil = now() + 450;
    endStroke(e, e.type === 'pointercancel');
  }

  function onPointerLeave(e) {
    if (e.type === 'pointerout' && e.relatedTarget) return;
    if (stroke) return;
    clearHover();
  }

  // Touch events follow pointer events. A pen stroke that began in browse mode (touch-action: auto) cancels
  // its touchstart so the browser never pans. A finger (touchType "direct") in browse is NEVER cancelled.
  function touchKind(e) {
    try {
      var t = e.changedTouches && e.changedTouches[0];
      return (t && t.touchType) || '';
    } catch (err) {
      return '';
    }
  }
  function onTouchStart(e) {
    if (state.mode !== 'browse') {
      swallow(e);
      return;
    }
    var kind = touchKind(e);
    if (kind === 'direct') return;
    if (kind === 'stylus' || (stroke && stroke.pointerType === 'pen')) swallow(e);
  }
  function onTouchFollow(e) {
    if (state.mode !== 'browse' || (stroke && touchKind(e) !== 'direct')) {
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    }
  }
  function onClick(e) {
    if (now() < suppressClickUntil || state.mode !== 'browse') swallow(e);
  }
  function onContextMenu(e) {
    if (stroke || state.mode !== 'browse') swallow(e);
  }

  var activeOpts = { capture: true, passive: false };
  window.addEventListener('pointerdown', onPointerDown, activeOpts);
  window.addEventListener('pointermove', onPointerMove, activeOpts);
  window.addEventListener('pointerup', onPointerUp, activeOpts);
  window.addEventListener('pointercancel', onPointerUp, activeOpts);
  window.addEventListener('pointerout', onPointerLeave, true);
  if (rootEl && rootEl.addEventListener) rootEl.addEventListener('pointerleave', onPointerLeave, false);
  window.addEventListener('touchstart', onTouchStart, activeOpts);
  window.addEventListener('touchmove', onTouchFollow, { capture: true, passive: true });
  window.addEventListener('touchend', onTouchFollow, { capture: true, passive: true });
  window.addEventListener('click', onClick, true);
  window.addEventListener('contextmenu', onContextMenu, true);
  window.addEventListener('dragstart', function (e) { if (stroke || state.mode !== 'browse') swallow(e); }, true);
  window.addEventListener('blur', function () { if (stroke) recoverStaleStroke(); });
  applyMode(); // start in a known state: browse, native touch-action

  // -------------------------------------------------------------------------
  // 4. Element-anchored scroll tracking
  // -------------------------------------------------------------------------

  var anchors = [];
  var anchorsRaf = 0;
  var mutationObs = null;

  function findByText(text) {
    var needle = norm(text).slice(0, 80);
    if (needle.length < 3 || !document.body || !document.createTreeWalker) return null;
    try {
      var walker = document.createTreeWalker(document.body, 4);
      var guard = 0;
      var node;
      while ((node = walker.nextNode()) && guard < 20000) {
        guard += 1;
        if (node.parentNode && SKIP_TEXT_PARENTS[node.parentNode.nodeName]) continue;
        if (norm(node.nodeValue).indexOf(needle) >= 0) return node.parentElement || node.parentNode;
      }
      // Text split across inline nodes: deepest element whose text contains the needle.
      var els = document.body.querySelectorAll('*');
      var found = null;
      for (var i = 0; i < els.length && i < 5000; i += 1) {
        if (SKIP_TEXT_PARENTS[els[i].nodeName]) continue;
        if (norm(els[i].textContent).indexOf(needle) >= 0) found = els[i];
      }
      return found;
    } catch (e) {
      return null;
    }
  }

  function resolveAnchor(a) {
    if (a.el && a.el.isConnected !== false) return a.el;
    a.el = null;
    if (a.missAt && now() - a.missAt < 1000) return null; // don't re-search a missing anchor every frame
    if (a.selector) {
      try { a.el = document.querySelector(a.selector); } catch (e) {}
    }
    if (!a.el && a.textExact) a.el = findByText(a.textExact);
    if (!a.el) a.missAt = now();
    return a.el;
  }

  function postAnchorRects() {
    var s = scrollXY();
    var vw = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    var size = docSize();
    var rects = {};
    anchors.forEach(function (a) {
      var el = resolveAnchor(a);
      var box = null;
      if (el && el.getBoundingClientRect) {
        var r = el.getBoundingClientRect();
        box = { left: r1(r.left), top: r1(r.top), width: r1(r.width), height: r1(r.height), found: true };
      } else if (a.fallbackPageRect) {
        var f = a.fallbackPageRect;
        box = { left: r1((f.left || 0) - s.x), top: r1((f.top || 0) - s.y), width: r1(f.width || 0), height: r1(f.height || 0), found: false };
      }
      if (!box) return;
      box.inView = box.left < vw && box.top < vh && box.left + box.width > 0 && box.top + box.height > 0;
      rects[a.id] = box;
    });
    post({
      type: 'preview:anchor_rects',
      scrollX: r1(s.x),
      scrollY: r1(s.y),
      docWidth: size.width,
      docHeight: size.height,
      innerWidth: vw,
      innerHeight: vh,
      pageUrl: location.href,
      route: currentRoute(),
      rects: rects,
    });
  }

  function scheduleAnchors() {
    if (anchorsRaf) return;
    anchorsRaf = raf(function () {
      anchorsRaf = 0;
      postAnchorRects();
    });
  }

  function setAnchors(list) {
    anchors = (Array.isArray(list) ? list : []).slice(0, 200).filter(function (a) {
      return a && (typeof a.id === 'string' || typeof a.id === 'number');
    }).map(function (a) {
      return {
        id: String(a.id),
        selector: typeof a.selector === 'string' ? a.selector : '',
        textExact: typeof a.textExact === 'string' ? a.textExact : '',
        fallbackPageRect: a.fallbackPageRect && typeof a.fallbackPageRect === 'object' ? a.fallbackPageRect : null,
        el: null,
        missAt: 0,
      };
    });
    try {
      if (anchors.length && !mutationObs && window.MutationObserver && document.body) {
        mutationObs = new MutationObserver(function () {
          anchors.forEach(function (a) { if (a.el && a.el.isConnected === false) a.el = null; });
          scheduleAnchors();
        });
        mutationObs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      } else if (!anchors.length && mutationObs) {
        mutationObs.disconnect();
        mutationObs = null;
      }
    } catch (e) {}
    scheduleAnchors();
  }

  window.addEventListener('scroll', scheduleAnchors, { capture: true, passive: true });
  window.addEventListener('resize', scheduleAnchors, { passive: true });
  try {
    if (window.ResizeObserver && rootEl) new window.ResizeObserver(scheduleAnchors).observe(rootEl);
  } catch (e) {}

  // -------------------------------------------------------------------------
  // Studio -> preview messages
  // -------------------------------------------------------------------------

  window.addEventListener('message', function (e) {
    if (e.origin !== HOME) return;
    if (parentWin && e.source !== parentWin) return;
    var d = e.data;
    if (!d || typeof d !== 'object' || typeof d.type !== 'string' || d.type.indexOf('studio:') !== 0) return;
    if (d.targetId && targetId && d.targetId !== targetId) return;
    switch (d.type) {
      case 'studio:config': {
        var prevMode = state.mode;
        if (Object.prototype.hasOwnProperty.call(MODES, d.mode)) state.mode = MODES[d.mode];
        if (COLORS[d.color]) state.color = d.color;
        if (typeof d.scale === 'number' && d.scale > 0.05 && d.scale <= 4) state.scale = d.scale;
        applyMode();
        if (state.mode === 'browse' && prevMode !== 'browse') clearHover();
        post({ type: 'preview:mode', mode: state.mode, color: state.color });
        break;
      }
      case 'studio:anchors':
        setAnchors(d.anchors);
        break;
      case 'studio:ping':
        post(readyPayload('ping'));
        scheduleAnchors();
        break;
      case 'studio:inspect': {
        var dom = d.rect
          ? inspectRect(d.rect.left, d.rect.top, d.rect.left + (d.rect.width || 0), d.rect.top + (d.rect.height || 0))
          : inspectPoint(Number(d.x) || 0, Number(d.y) || 0);
        post({ type: 'preview:inspect', requestId: d.requestId || null, dom: dom });
        break;
      }
      case 'studio:scroll_to': {
        try {
          var behavior = d.behavior === 'smooth' ? 'smooth' : 'auto';
          var el = d.selector ? document.querySelector(d.selector) : null;
          if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: behavior });
          else if (typeof d.pageY === 'number' || typeof d.pageX === 'number') window.scrollTo({ left: d.pageX || 0, top: d.pageY || 0, behavior: behavior });
        } catch (err) {}
        scheduleAnchors();
        break;
      }
      default:
        break;
    }
  });

  window.addEventListener('popstate', function () { scheduleReady('popstate'); });
  window.addEventListener('hashchange', function () { scheduleReady('hashchange'); });
  window.addEventListener('load', function () { scheduleReady('load'); });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { scheduleReady('domcontentloaded'); });
  } else {
    scheduleReady('domcontentloaded');
  }

  window.__floorPreviewBridge = {
    version: VERSION,
    targetId: targetId,
    toProxy: toProxy,
    toUpstream: toUpstream,
    inspectPoint: inspectPoint,
    inspectRect: inspectRect,
    buildSelector: buildSelector,
    getState: function () {
      return { mode: state.mode, color: state.color, scale: state.scale, tapSlop: tapSlop(), drawing: Boolean(stroke), tool: stroke ? stroke.tool : null, anchors: anchors.length };
    },
  };
})();
