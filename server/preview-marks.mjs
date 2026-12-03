import { sniffImageMime } from './attachments.mjs';

export const MAX_MARKS = 30;
// `box` (drag) + `pin` (tap) + `arrow` are the live gestures; `circle` / `draw` stay accepted for older drops.
export const MARK_KINDS = new Set(['box', 'pin', 'arrow', 'circle', 'draw', 'note']);
export const KIND_TAGS = { box: '[BOX]' };
export const MARK_COLORS = new Set(['lime', 'red', 'green']);
export const STYLE_KEYS = ['fontSize', 'fontWeight', 'color', 'backgroundColor', 'padding', 'borderRadius', 'display', 'fontFamily', 'margin'];
const SNAPSHOT_MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const MAX_POINTS_PER_MARK = 240;

export const INTENT_TAGS = {
  move: '[MOVE A → B]',
  cut: '[CUT / REMOVE]',
  keep: '[KEEP / LOCK]',
  note: '[NOTE]',
};

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function str(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}

function oneLine(value, max) {
  return str(value, max * 2).replace(/\s+/g, ' ').trim().slice(0, max);
}

function num(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

const r1 = (n) => Math.round(n * 10) / 10;

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = num(rect.left ?? rect.x);
  const top = num(rect.top ?? rect.y);
  const width = num(rect.width ?? rect.w);
  const height = num(rect.height ?? rect.h);
  if (left === null || top === null) return null;
  return { left: r1(left), top: r1(top), width: r1(Math.max(0, width || 0)), height: r1(Math.max(0, height || 0)) };
}

/** Sanitize a bridge DOM descriptor (`inspectPoint`/`inspectRect` output). */
export function normalizeDom(dom) {
  if (!dom || typeof dom !== 'object') return null;
  const selector = oneLine(dom.selector, 400);
  const tag = oneLine(dom.tag, 40).toLowerCase();
  const text = oneLine(dom.text, 200);
  const q = dom.quote && typeof dom.quote === 'object' ? dom.quote : null;
  const quote = q
    ? { type: 'TextQuoteSelector', exact: oneLine(q.exact, 300), prefix: oneLine(q.prefix, 64), suffix: oneLine(q.suffix, 64) }
    : null;
  const styles = {};
  if (dom.styles && typeof dom.styles === 'object') {
    for (const key of STYLE_KEYS) {
      const v = oneLine(dom.styles[key], 120);
      if (v) styles[key] = v;
    }
  }
  if (!selector && !tag && !text && !(quote && quote.exact)) return null;
  const out = { selector, tag, text };
  if (quote && (quote.exact || quote.prefix || quote.suffix)) out.quote = quote;
  if (Object.keys(styles).length) out.styles = styles;
  const rect = normalizeRect(dom.rect);
  const pageRect = normalizeRect(dom.pageRect);
  if (rect) out.rect = rect;
  if (pageRect) out.pageRect = pageRect;
  return out;
}

export function markIntent(mark) {
  if (mark.kind === 'arrow') return 'move';
  if (mark.color === 'red') return 'cut';
  if (mark.color === 'green') return 'keep';
  return 'note';
}

function normalizePoints(points) {
  if (!Array.isArray(points)) return [];
  const clean = [];
  for (const p of points) {
    const x = num(p?.x ?? p?.pageX);
    const y = num(p?.y ?? p?.pageY);
    if (x !== null && y !== null) clean.push({ x: Math.round(x), y: Math.round(y) });
  }
  if (clean.length <= MAX_POINTS_PER_MARK) return clean;
  // Evenly down-sample long strokes, always keeping the last point (arrow tips matter).
  const step = clean.length / (MAX_POINTS_PER_MARK - 1);
  const out = [];
  for (let i = 0; i < MAX_POINTS_PER_MARK - 1; i += 1) out.push(clean[Math.floor(i * step)]);
  out.push(clean[clean.length - 1]);
  return out;
}

/** Validate + sanitize the submitted marks (non-empty, at most 30). Throws 400 on bad input. */
export function normalizeMarks(raw) {
  if (!Array.isArray(raw) || !raw.length) throw httpError('marks must be a non-empty array');
  if (raw.length > MAX_MARKS) throw httpError(`At most ${MAX_MARKS} marks per markup drop`);
  return raw.map((m, i) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw httpError(`Mark #${i + 1} must be an object`);
    const kind = MARK_KINDS.has(m.kind) ? m.kind : 'draw';
    const color = MARK_COLORS.has(m.color) ? m.color : 'lime';
    const mark = {
      n: i + 1,
      id: oneLine(m.id, 64) || `m${i + 1}`,
      kind,
      color,
      note: str(m.note, 1000),
      dom: normalizeDom(m.dom || m.startDom),
      targetDom: normalizeDom(m.targetDom || m.endDom),
      pageUrl: oneLine(m.pageUrl || m.route, 1024),
      scrollX: Math.round(num(m.scrollX) || 0),
      scrollY: Math.round(num(m.scrollY) || 0),
      rect: normalizeRect(m.rect),
      pageRect: normalizeRect(m.pageRect),
      points: normalizePoints(m.points),
    };
    const contender = normalizeContender(m.contender);
    if (contender) mark.contender = contender;
    mark.intent = markIntent(mark);
    return mark;
  });
}

/** `'A' | 'B'` (case-insensitive, `take b` ok) or null. */
export function normalizeContender(value) {
  const v = typeof value === 'string' ? value.trim().toUpperCase().replace(/^TAKE\s+/, '') : '';
  return v === 'A' || v === 'B' ? v : null;
}

export const MAX_PIN_REPLIES = 10;

/** Human answers to pre-flight pins: `[{ id?, label?, reply }]` (blank replies dropped). */
export function normalizePinReplies(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw httpError('pinReplies must be an array');
  if (raw.length > MAX_PIN_REPLIES) throw httpError(`At most ${MAX_PIN_REPLIES} pin replies`);
  const out = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const reply = str(r.reply, 600);
    const id = oneLine(r.id, 64);
    const label = oneLine(r.label, 16);
    if (reply && (id || label)) out.push({ id: id || null, label: label || null, reply });
  }
  return out;
}

/** Living-mark seeds for `channel.activePreview.livingMarks` from normalized marks. */
export function livingMarkSeeds(marks) {
  return marks.map((m) => ({
    num: m.n,
    id: m.id,
    kind: m.kind,
    intent: m.intent,
    contender: m.contender || null,
    label: m.intent === 'move'
      ? [m.dom?.selector || m.dom?.tag, m.targetDom?.selector || m.targetDom?.tag].filter(Boolean).join(' → ') || null
      : (m.dom?.selector || m.dom?.tag || null),
    note: m.note ? m.note.replace(/\s+/g, ' ').slice(0, 240) : null,
  }));
}

export function normalizeViewport(v) {
  if (typeof v === 'string') return oneLine(v, 60) || null;
  if (!v || typeof v !== 'object') return null;
  const width = num(v.width ?? v.w);
  const height = num(v.height ?? v.h);
  const dpr = num(v.dpr ?? v.devicePixelRatio);
  const label = oneLine(v.label || v.name || v.device, 40);
  if (!width && !height && !label) return null;
  return {
    ...(width ? { width: Math.round(width) } : {}),
    ...(height ? { height: Math.round(height) } : {}),
    ...(dpr ? { dpr: r1(dpr) } : {}),
    ...(label ? { label } : {}),
  };
}

export function viewportText(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  const dims = v.width && v.height ? `${v.width}×${v.height}` : '';
  return [dims, v.label].filter(Boolean).join(' · ');
}

/**
 * Accept a data URL or raw base64 PNG/JPEG/WEBP. Returns an `attachments.save()` input or null.
 * Final magic-byte validation happens in the attachment store.
 */
export function parseSnapshot(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw httpError('snapshotBase64 must be a base64 string or data URL');
  let b64 = raw.trim();
  let mime = null;
  const dataUrl = b64.match(/^data:([^;,]+);base64,/i);
  if (dataUrl) {
    mime = dataUrl[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : dataUrl[1].toLowerCase();
    b64 = b64.slice(dataUrl[0].length);
  }
  b64 = b64.replace(/\s+/g, '');
  if (!b64) throw httpError('snapshotBase64 is empty');
  if (!mime) mime = sniffImageMime(Buffer.from(b64.slice(0, 64), 'base64'));
  const ext = SNAPSHOT_MIME_EXT[mime];
  if (!ext) throw httpError('Snapshot must be a PNG, JPEG, or WEBP image', 415);
  return { mimeType: mime, dataBase64: b64, filename: `preview-markup.${ext}` };
}

function code(s) {
  const clean = String(s || '').replace(/\s+/g, ' ');
  return clean.includes('`') ? `\`\` ${clean} \`\`` : `\`${clean}\``;
}

function quoteText(s, max = 80) {
  const clean = oneLine(s, max + 1);
  return `"${clean.length > max ? `${clean.slice(0, max - 1)}…` : clean}"`;
}

function domLabel(dom) {
  if (!dom) return '';
  return dom.selector ? code(dom.selector) : (dom.tag ? code(dom.tag) : '');
}

const TRANSPARENT = new Set(['rgba(0, 0, 0, 0)', 'transparent']);
const ZEROISH = new Set(['0px', '0', '0px 0px', '0px 0px 0px 0px', 'normal']);

export function formatStyles(styles) {
  if (!styles) return '';
  const bits = [];
  const font = [styles.fontSize, styles.fontWeight].filter(Boolean).join('/');
  if (font) bits.push(`font ${font}`);
  if (styles.fontFamily) bits.push(styles.fontFamily.split(',')[0].replace(/["']/g, '').trim());
  if (styles.color) bits.push(`color ${styles.color}`);
  if (styles.backgroundColor && !TRANSPARENT.has(styles.backgroundColor)) bits.push(`bg ${styles.backgroundColor}`);
  if (styles.padding && !ZEROISH.has(styles.padding)) bits.push(`padding ${styles.padding}`);
  if (styles.margin && !ZEROISH.has(styles.margin)) bits.push(`margin ${styles.margin}`);
  if (styles.borderRadius && !ZEROISH.has(styles.borderRadius)) bits.push(`radius ${styles.borderRadius}`);
  if (styles.display) bits.push(styles.display);
  return bits.join(' · ');
}

function formatQuoteContext(dom) {
  const q = dom?.quote;
  const exact = q?.exact || dom?.text;
  if (!exact) return '';
  const ctx = [];
  if (q?.prefix) ctx.push(`after "…${oneLine(q.prefix, 32)}"`);
  if (q?.suffix) ctx.push(`before "${oneLine(q.suffix, 32)}…"`);
  return `${quoteText(exact)}${ctx.length ? ` (${ctx.join(' · ')})` : ''}`;
}

function formatBox(rect) {
  return rect ? `${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}×${Math.round(rect.height)}` : '';
}

const isPoint = (rect) => Boolean(rect) && Math.round(rect.width) === 0 && Math.round(rect.height) === 0;

/** `region 12,400 200×80` / `box …` for areas; `point 200,430` for a pin's zero-size spot. */
function formatPlace(rect, areaWord) {
  if (!rect) return '';
  return isPoint(rect) ? `point ${Math.round(rect.left)},${Math.round(rect.top)}` : `${areaWord} ${formatBox(rect)}`;
}

/**
 * Build the room message for a markup drop. `toRoute(url)` maps proxy/page URLs to the upstream route
 * shown to agents (defaults to identity).
 */
export function formatMarkupText({
  previewTitle,
  previewUrl,
  viewport,
  marks,
  snapshot = null,
  toRoute = (u) => u,
  contenders = null,
  pinReplies = [],
  capture = null,
}) {
  const title = oneLine(previewTitle, 160) || 'Live preview';
  const vp = viewportText(viewport);
  const remix = marks.some((m) => m.contender === 'B');
  const lines = [`**Preview Markup — ${title}${vp ? ` (${vp})` : ''}**`];
  const meta = [];
  if (previewUrl) meta.push(`Page: ${previewUrl}`);
  if (marks.length || !pinReplies.length) meta.push(`${marks.length} mark${marks.length === 1 ? '' : 's'}`);
  if (pinReplies.length) meta.push(`${pinReplies.length} pin repl${pinReplies.length === 1 ? 'y' : 'ies'}`);
  if (snapshot) meta.push('snapshot attached');
  lines.push(meta.join(' · '));
  if (remix && contenders) {
    const take = (label, c) => (c ? `Take ${label}: ${oneLine(c.title, 120) || 'Untitled'}${c.url ? ` (${c.url})` : ''}` : '');
    const both = [take('A', contenders.a), take('B', contenders.b)].filter(Boolean);
    if (both.length) lines.push(`A | B remix · ${both.join(' · ')}`);
  }
  if (capture && (capture.annotated || capture.crops?.length)) {
    const bits = [];
    if (capture.annotated) bits.push(capture.annotated > 1 ? `${capture.annotated} annotated views (Take A + Take B)` : 'annotated view');
    if (capture.crops?.length) bits.push(`${capture.crops.length} close-up${capture.crops.length === 1 ? '' : 's'} (${capture.crops.map((n) => `#${n}`).join(', ')})`);
    lines.push(`2x capture attached: ${bits.join(' + ')}`);
  }

  for (const mark of marks) {
    lines.push('');
    const tag = [KIND_TAGS[mark.kind], INTENT_TAGS[mark.intent]].filter(Boolean).join(' ');
    let head = `**${remix ? `[Take ${mark.contender || 'A'}] ` : ''}#${mark.n} ${tag}**`;
    if (mark.intent === 'move') {
      const a = domLabel(mark.dom) || '(start)';
      const b = domLabel(mark.targetDom) || '(drop point)';
      head += ` ${a} → ${b}`;
    } else if (mark.dom) {
      head += ` ${domLabel(mark.dom)}`;
    } else if (mark.pageRect || mark.rect) {
      head += ` ${formatPlace(mark.pageRect || mark.rect, 'region')}`;
    }
    lines.push(head);

    if (mark.intent === 'move') {
      const aText = formatQuoteContext(mark.dom);
      const bText = formatQuoteContext(mark.targetDom);
      if (aText) lines.push(`- A: ${aText}`);
      if (bText) lines.push(`- B: ${bText}`);
    } else {
      const t = formatQuoteContext(mark.dom);
      if (t) lines.push(`- Text: ${t}`);
    }
    if (mark.kind === 'box' && mark.dom && (mark.pageRect || mark.rect)) {
      lines.push(`- Region: ${formatBox(mark.pageRect || mark.rect)} (boxed${mark.pageRect ? ', page px' : ''})`);
    }
    if (mark.note) lines.push(`- Note: ${mark.note.replace(/\s*\n+\s*/g, ' / ')}`);
    const style = formatStyles(mark.dom?.styles);
    if (style) lines.push(`- Style: ${style}`);
    const at = [];
    const route = mark.pageUrl ? toRoute(mark.pageUrl) : '';
    if (route) at.push(route);
    if (mark.scrollX || mark.scrollY) at.push(`scroll ${mark.scrollX},${mark.scrollY}`);
    const place = formatPlace(mark.dom?.pageRect || mark.pageRect, 'box');
    if (place) at.push(place);
    if (at.length) lines.push(`- At: ${at.join(' · ')}`);
  }

  if (pinReplies.length) {
    lines.push('', '**Pre-flight Pin Replies**');
    for (const r of pinReplies) {
      const re = r.note ? ` (re: ${quoteText(r.note, 80)})` : '';
      lines.push(`- ${oneLine(r.label, 16) || 'Pin'}: ${quoteText(r.reply, 280)}${re}`);
    }
  }

  return lines.join('\n');
}

/** Alias: the room-message formatter for a markup drop (A|B remix + pin replies aware). */
export const formatMarkupMessage = formatMarkupText;
