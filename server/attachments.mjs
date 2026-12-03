import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson, readJsonFile } from './fsutil.mjs';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const ATTACHMENT_MIME_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
export const ATTACHMENT_EXT_MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

const CHANNEL_ID_RE = /^c-[a-z0-9-]+$/;
const ATTACHMENT_ID_RE = /^a-[a-z0-9]+-[a-f0-9]{8}$/;
export const ATTACHMENT_FILE_RE = /^(a-[a-z0-9]+-[a-f0-9]{8})\.(png|jpg|webp|gif)$/;

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/** Magic-byte check so a file can only be stored under the image type it really is. */
export function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

export function sanitizeFilename(name, ext = 'png') {
  const leaf = String(name || '').split(/[\\/]/).pop() || '';
  const clean = leaf
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .replace(/^[.\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return clean || `screenshot.${ext}`;
}

export function createAttachmentStore(stateDir) {
  const rootDir = path.resolve(stateDir, 'attachments');

  function channelDir(channelId) {
    if (!CHANNEL_ID_RE.test(String(channelId || ''))) return null;
    return path.join(rootDir, channelId);
  }

  function containedPath(dir, file) {
    const resolved = path.resolve(dir, file);
    return resolved.startsWith(dir + path.sep) ? resolved : null;
  }

  function record(channelId, id, ext, meta = {}) {
    const dir = channelDir(channelId);
    return {
      id,
      filename: sanitizeFilename(meta.filename, ext),
      mimeType: ATTACHMENT_EXT_MIME[ext],
      size: Number(meta.size) || 0,
      url: `/api/attachments/${channelId}/${id}.${ext}`,
      path: path.join(dir, `${id}.${ext}`),
    };
  }

  function save(channelId, { filename, mimeType, dataBase64 } = {}) {
    const dir = channelDir(channelId);
    if (!dir) throw httpError('Invalid channel id');
    const mime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
    const ext = ATTACHMENT_MIME_EXT[mime];
    if (!ext) throw httpError('Only PNG, JPEG, WEBP, or GIF images are allowed', 415);
    if (typeof dataBase64 !== 'string' || !dataBase64.trim()) throw httpError('dataBase64 is required');

    let b64 = dataBase64.trim();
    const dataUrl = b64.match(/^data:([^;,]+);base64,/i);
    if (dataUrl) {
      if (dataUrl[1].toLowerCase() !== mime) throw httpError('Data URL type does not match mimeType');
      b64 = b64.slice(dataUrl[0].length);
    }
    b64 = b64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64)) throw httpError('dataBase64 is not valid base64');
    if (Math.floor((b64.length * 3) / 4) > MAX_ATTACHMENT_BYTES + 3) throw httpError('Image is larger than 10 MB', 413);
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) throw httpError('Image is empty');
    if (buf.length > MAX_ATTACHMENT_BYTES) throw httpError('Image is larger than 10 MB', 413);
    const sniffed = sniffImageMime(buf);
    if (sniffed !== mime) throw httpError(`File contents are not a valid ${mime} image`);

    fs.mkdirSync(dir, { recursive: true });
    const id = `a-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const filePath = containedPath(dir, `${id}.${ext}`);
    if (!filePath) throw httpError('Invalid attachment path');
    fs.writeFileSync(filePath, buf, { flag: 'wx' });
    const meta = {
      id,
      ext,
      filename: sanitizeFilename(filename, ext),
      mimeType: mime,
      size: buf.length,
      createdAt: new Date().toISOString(),
    };
    atomicWriteJson(path.join(dir, `${id}.json`), meta);
    return { ...record(channelId, id, ext, meta), createdAt: meta.createdAt };
  }

  /**
   * Resolve a client-supplied attachment reference to a canonical record, or throw 400.
   * Only files that really exist inside `stateDir/attachments/<channelId>/` are accepted; any
   * client-supplied `path`/`url` must point there too (never trusted, always re-derived).
   */
  function resolveRef(channelId, ref) {
    const dir = channelDir(channelId);
    if (!dir) throw httpError('Invalid channel id');
    const r = typeof ref === 'string' ? { id: ref } : (ref && typeof ref === 'object' ? ref : null);
    if (!r) throw httpError('Invalid attachment reference');

    const names = [];
    if (typeof r.url === 'string' && r.url) {
      const m = r.url.match(/^\/api\/attachments\/(c-[a-z0-9-]+)\/([^/?#]+)$/);
      if (!m || m[1] !== channelId) throw httpError('Attachment url must belong to this channel');
      names.push(m[2]);
    }
    if (typeof r.path === 'string' && r.path) {
      const abs = path.resolve(r.path);
      if (!abs.startsWith(dir + path.sep) || path.dirname(abs) !== dir) {
        throw httpError('Attachment path must be inside this channel\'s attachments folder');
      }
      names.push(path.basename(abs));
    }

    let id = null;
    let ext = null;
    for (const name of names) {
      const m = String(name).match(ATTACHMENT_FILE_RE);
      if (!m) throw httpError('Invalid attachment file name');
      if (id && (id !== m[1] || ext !== m[2])) throw httpError('Attachment references disagree');
      id = m[1];
      ext = m[2];
    }
    if (typeof r.id === 'string' && r.id) {
      if (!ATTACHMENT_ID_RE.test(r.id)) throw httpError('Invalid attachment id');
      if (id && id !== r.id) throw httpError('Attachment references disagree');
      id = r.id;
    }
    if (!id) throw httpError('Attachment id is required');

    const metaPath = containedPath(dir, `${id}.json`);
    const meta = metaPath ? readJsonFile(metaPath, null) : null;
    if (!ext) ext = meta && ATTACHMENT_EXT_MIME[meta.ext] ? meta.ext : null;
    if (!ext) throw httpError(`Attachment ${id} not found`);
    const filePath = containedPath(dir, `${id}.${ext}`);
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw httpError(`Attachment ${id} not found`);
    }
    const size = meta?.size || fs.statSync(filePath).size;
    return record(channelId, id, ext, { filename: meta?.filename || r.filename, size });
  }

  /** Locate a stored file for serving; returns null on anything suspicious. */
  function locate(channelId, file) {
    const dir = channelDir(channelId);
    if (!dir) return null;
    const m = String(file || '').match(ATTACHMENT_FILE_RE);
    if (!m) return null;
    const filePath = containedPath(dir, file);
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    return { path: filePath, mimeType: ATTACHMENT_EXT_MIME[m[2]] };
  }

  function absPathFor(channelId, attachment) {
    const dir = channelDir(channelId);
    const file = attachment?.url ? String(attachment.url).split('/').pop() : '';
    if (dir && ATTACHMENT_FILE_RE.test(file)) return path.join(dir, file);
    return attachment?.path || null;
  }

  return { rootDir, channelDir, save, resolveRef, locate, absPathFor };
}
