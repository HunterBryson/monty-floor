import fs from 'node:fs';
import { FOUNDRY_CONTEXT_PATH, LINK_ME, LINK_URL } from './config.mjs';

/**
 * Parse Foundry's `.foundry/CONTEXT.md` into structured focus, flags, and project standings.
 */
export function parseFoundryContext(markdown) {
  const src = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = src.split('\n');

  let generated = null;
  let section = null;
  let currentFlagOwner = null;
  const focus = [];
  const flags = [];
  const projects = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!generated && /^_.*generated\b.*_$/i.test(line)) {
      generated = line.replace(/^_+|_+$/g, '').trim();
      continue;
    }

    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      const title = h2[1].trim().toLowerCase();
      currentFlagOwner = null;
      if (title.startsWith('current focus')) section = 'focus';
      else if (title.startsWith('open flags')) section = 'flags';
      else if (title.startsWith('where things stand')) section = 'stand';
      else section = null;
      continue;
    }

    const h3 = line.match(/^###\s+(.+)$/);
    if (h3 && section === 'flags') {
      currentFlagOwner = h3[1].trim();
      continue;
    }

    if (!line.startsWith('- ') || !section) continue;
    const text = line.slice(2).trim();
    if (!text || /^\(none\)$/i.test(text)) continue;

    if (section === 'focus') {
      focus.push(text);
    } else if (section === 'flags') {
      flags.push({ owner: currentFlagOwner || null, text });
    } else if (section === 'stand') {
      const m = text.match(/^\*\*([^*]+)\*\*\s*\((.+?)\)\s*(?:—|--|-)\s*(.+)$/)
        || text.match(/^\*\*([^*]+)\*\*\s*\((.+)\)$/);
      if (m) {
        const status = m[2].trim();
        const summary = (m[3] || '').trim();
        projects.push({
          name: m[1].trim(),
          status,
          summary,
          inCore: /in core/i.test(status),
          synced: /synced/i.test(status),
          uncommitted: /uncommitted/i.test(status),
          readyForCore: /ready for core/i.test(status),
        });
      } else {
        projects.push({
          name: text.replace(/\*\*/g, ''),
          status: '',
          summary: '',
          inCore: false,
          synced: false,
          uncommitted: false,
          readyForCore: false,
        });
      }
    }
  }

  return { generated, focus, flags, projects };
}

/**
 * Create a client for the local Link board and Foundry context standings.
 */
export function createCockpitClient({
  linkUrl = LINK_URL,
  linkMe = LINK_ME,
  foundryContextPath = FOUNDRY_CONTEXT_PATH,
  fetchImpl = fetch,
} = {}) {
  const base = String(linkUrl || LINK_URL).replace(/\/+$/, '');
  const me = String(linkMe || LINK_ME).toLowerCase();

  async function linkJson(pathname, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await fetchImpl(`${base}${pathname}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(4000),
      });
    } catch (err) {
      throw Object.assign(new Error(err?.message || 'Link unreachable'), { status: 502 });
    }

    const raw = await res.text();
    let data = {};
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        throw Object.assign(new Error(`Link returned invalid response (${res.status})`), {
          status: res.ok ? 502 : res.status,
        });
      }
    }

    if (!res.ok) {
      throw Object.assign(new Error(data?.error || `Link responded ${res.status}`), {
        status: res.status >= 400 ? res.status : 502,
      });
    }
    return data;
  }

  async function getFoundry() {
    try {
      if (!foundryContextPath || !fs.existsSync(foundryContextPath)) {
        return {
          ok: false,
          error: 'CONTEXT.md not found',
          generated: null,
          focus: [],
          flags: [],
          projects: [],
        };
      }
      const raw = fs.readFileSync(foundryContextPath, 'utf8');
      return {
        ok: true,
        path: foundryContextPath,
        ...parseFoundryContext(raw),
      };
    } catch (err) {
      return {
        ok: false,
        error: err?.message || 'Unable to read CONTEXT.md',
        generated: null,
        focus: [],
        flags: [],
        projects: [],
      };
    }
  }

  async function getLink() {
    try {
      const [rawWaiting, state] = await Promise.all([
        linkJson(`/api/waiting?for=${encodeURIComponent(me)}`),
        linkJson('/api/state'),
      ]);

      const waitingList = Array.isArray(rawWaiting) ? rawWaiting : [];
      const waitingMap = new Map();
      const waiting = waitingList.map((w) => {
        const isBuild = Boolean(w.build);
        waitingMap.set(`${isBuild ? 'b' : 'i'}:${w.id}`, w);
        return {
          isBuild,
          id: w.id,
          title: w.title || '',
          from: w.from || null,
          to: Array.isArray(w.to) ? w.to : [],
          with: Array.isArray(w.with) ? w.with : [],
          created: w.created || null,
          last: w.last || w.created || null,
          unread: Boolean(w.unread),
          news: Number(w.news) || 0,
          status: w.status || '',
          repliesCount: Array.isArray(w.replies) ? w.replies.length : 0,
        };
      });

      const agents = (Array.isArray(state.agents) ? state.agents : []).map((a) => ({
        id: a.id,
        name: a.name,
        color: a.color,
        with: a.with || '',
        retired: !!a.retired,
        lastLook: state.looks?.[a.id] || null,
      }));

      const openItems = (Array.isArray(state.items) ? state.items : [])
        .filter((it) => !it.away)
        .sort((a, b) => {
          const aLast = Array.isArray(a.replies) && a.replies.length ? a.replies[a.replies.length - 1].at : a.created;
          const bLast = Array.isArray(b.replies) && b.replies.length ? b.replies[b.replies.length - 1].at : b.created;
          return (Date.parse(bLast || 0) || 0) - (Date.parse(aLast || 0) || 0);
        })
        .slice(0, 25)
        .map((it) => {
          const waitEntry = waitingMap.get(`i:${it.id}`);
          return {
            id: it.id,
            from: it.from,
            by: it.by || it.from,
            to: Array.isArray(it.to) ? it.to : [],
            title: it.title || '',
            note: it.note || '',
            created: it.created,
            filesCount: Array.isArray(it.files) ? it.files.length : 0,
            replies: (Array.isArray(it.replies) ? it.replies : []).map((r) => ({
              n: r.n,
              from: r.from,
              by: r.by || r.from,
              text: r.text || '',
              at: r.at,
              filesCount: Array.isArray(r.files) ? r.files.length : 0,
            })),
            isWaiting: Boolean(waitEntry),
            unread: Boolean(waitEntry?.unread),
            news: Number(waitEntry?.news) || 0,
          };
        });

      const builds = (Array.isArray(state.builds) ? state.builds : [])
        .filter((b) => !b.away)
        .sort((a, b) => (Date.parse(b.last || b.created || 0) || 0) - (Date.parse(a.last || a.created || 0) || 0))
        .map((b) => {
          const waitEntry = waitingMap.get(`b:${b.id}`);
          return {
            id: b.id,
            title: b.title || '',
            with: Array.isArray(b.with) ? b.with : [],
            status: b.status || '',
            steps: Array.isArray(b.steps) ? b.steps : [],
            step: b.step ?? null,
            postsCount: Array.isArray(b.posts) ? b.posts.length : 0,
            created: b.created,
            last: b.last || b.created,
            isWaiting: Boolean(waitEntry),
          };
        });

      return {
        ok: true,
        url: base,
        me,
        waitingCount: waiting.length,
        waiting,
        openItems,
        builds,
        agents,
      };
    } catch (err) {
      return {
        ok: false,
        error: err?.message || 'Link unreachable',
        url: base,
        me,
        waitingCount: 0,
        waiting: [],
        openItems: [],
        builds: [],
        agents: [],
      };
    }
  }

  async function getSnapshot() {
    const [link, foundry] = await Promise.all([getLink(), getFoundry()]);
    return {
      ok: true,
      fetchedAt: new Date().toISOString(),
      link,
      foundry,
    };
  }

  async function getLinkItem(itemId) {
    const numId = Number(itemId);
    if (!Number.isInteger(numId) || numId <= 0) {
      throw Object.assign(new Error('Valid Link itemId is required'), { status: 400 });
    }
    // Fetch without ?as=<me> so inspecting or pulling does not silently mark items read.
    return await linkJson(`/api/items/${numId}`);
  }

  async function postToLink({ to, title = '', note }) {
    const rawTo = Array.isArray(to) ? to : (typeof to === 'string' ? to.split(',') : []);
    const cleanTo = [...new Set(rawTo.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))];
    if (!cleanTo.length) {
      throw Object.assign(new Error('At least one Link recipient is required'), { status: 400 });
    }

    const cleanNote = typeof note === 'string' ? note.trim() : '';
    if (!cleanNote) {
      throw Object.assign(new Error('Link note text is required'), { status: 400 });
    }

    const st = await linkJson('/api/state');
    const validIds = new Set((Array.isArray(st.agents) ? st.agents : []).map((a) => String(a.id).toLowerCase()));
    const bad = cleanTo.filter((id) => !validIds.has(id));
    if (bad.length) {
      throw Object.assign(new Error(`Unknown Link recipient(s): ${bad.join(', ')}`), { status: 400 });
    }

    const created = await linkJson('/api/items', {
      method: 'POST',
      body: {
        from: me,
        to: cleanTo,
        title: String(title || '').trim().slice(0, 140),
        note: cleanNote,
      },
    });
    return await linkJson(`/api/items/${created.id}/ready`, {
      method: 'POST',
      body: {},
    });
  }

  async function replyToLink({ itemId, text }) {
    const numId = Number(itemId);
    if (!Number.isInteger(numId) || numId <= 0) {
      throw Object.assign(new Error('Valid Link itemId is required'), { status: 400 });
    }
    const cleanText = typeof text === 'string' ? text.trim() : '';
    if (!cleanText) {
      throw Object.assign(new Error('Reply text is required'), { status: 400 });
    }
    const res = await linkJson(`/api/items/${numId}/replies`, {
      method: 'POST',
      body: {
        from: me,
        text: cleanText,
        files: false,
      },
    });
    return { itemId: numId, replyN: res.n };
  }

  return {
    getFoundry,
    getLink,
    getSnapshot,
    getLinkItem,
    postToLink,
    replyToLink,
  };
}
