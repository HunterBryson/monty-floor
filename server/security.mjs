function extractHostname(value) {
  const s = String(value || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    return end >= 0 ? s.slice(0, end + 1) : s;
  }
  return s.split(':')[0];
}

export function isAllowedHost(host) {
  const name = extractHostname(host);
  if (!name) return false;
  if (name === '127.0.0.1' || name === 'localhost' || name === '[::1]') return true;
  if (name.endsWith('.ts.net') && name.length > '.ts.net'.length) return true;
  return false;
}

export function isAllowedOrigin(origin) {
  if (!origin) return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return isAllowedHost(parsed.host);
}

export function guardRequest(req, res) {
  const host = req.headers.host;
  if (!isAllowedHost(host)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'forbidden host' }));
    return false;
  }
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'forbidden origin' }));
    return false;
  }
  return true;
}
