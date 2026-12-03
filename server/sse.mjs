const GLOBAL_EVENTS = new Set([
  'message',
  'turn_start',
  'turn_end',
  'channel_created',
  'channel_updated',
  'room_closing',
  'room_closed',
  'seat_saved',
  'api_spend',
  'gauge_updated',
  'rig_updated',
]);

export function createSseHub() {
  const subscribers = new Map(); // channelId | '*' -> Set<ServerResponse>

  function add(key, res) {
    let set = subscribers.get(key);
    if (!set) {
      set = new Set();
      subscribers.set(key, set);
    }
    set.add(res);
  }

  function remove(key, res) {
    const set = subscribers.get(key);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) subscribers.delete(key);
  }

  function sendRaw(res, payload) {
    try {
      res.write(payload);
    } catch {
      // Closed client socket; cleaned up on close.
    }
  }

  function subscribe(channelId, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    sendRaw(res, ': connected\n\n');

    add(channelId, res);
    res.on('close', () => remove(channelId, res));
  }

  function emit(channelId, event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    const channelSubs = subscribers.get(channelId);
    if (channelSubs) {
      for (const res of channelSubs) sendRaw(res, payload);
    }
    if (channelId !== '*' && GLOBAL_EVENTS.has(event)) {
      const globalPayload = `event: channel_update\ndata: ${JSON.stringify({ channelId, event, data })}\n\n`;
      const globalSubs = subscribers.get('*');
      if (globalSubs) {
        for (const res of globalSubs) sendRaw(res, globalPayload);
      }
    }
  }

  const keepalive = setInterval(() => {
    for (const set of subscribers.values()) {
      for (const res of set) sendRaw(res, ': ping\n\n');
    }
  }, 20_000);
  keepalive.unref();

  function close() {
    clearInterval(keepalive);
    for (const set of subscribers.values()) {
      for (const res of set) {
        try { res.end(); } catch {}
      }
    }
    subscribers.clear();
  }

  return { subscribe, emit, close };
}
