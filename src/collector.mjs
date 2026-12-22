/**
 * Runs inside the page, before any page script. It buffers console output,
 * exceptions and failed requests into `window.__browsin` so that `browsin logs`
 * can drain them later — which is what keeps browsin daemon-free: the buffer
 * lives in the page, not in a background process the CLI would have to talk to.
 *
 * Idempotent on purpose: it is injected on every navigation and on every attach.
 *
 * Every entry carries a sequence number, and `mark()` names this document and
 * the last number handed out: a command takes a mark when it starts and splits
 * the buffer at it when it ends (see `recordLogs` in commands.mjs), without
 * draining anything up front — a command that fails early leaves the buffer
 * whole for `logs`.
 */
export const COLLECTOR = `(() => {
  if (window.__browsin) return;
  const MAX = 200;
  const buf = [];
  const doc = Math.random().toString(36).slice(2);
  let seq = 0;
  const push = (kind, msg) => {
    buf.push({ kind, msg: String(msg).slice(0, 600), seq: ++seq });
    if (buf.length > MAX) buf.shift();
  };
  window.__browsin = { drain: () => buf.splice(0, buf.length), peek: () => buf.slice(), mark: () => ({ doc, seq }) };

  const fmt = (v) => {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return v.message;
    if (typeof v !== 'object' || v === null) { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } }
    return brief(v);
  };
  // JSON of an object, stopping once the entry is full. A game that logs a mesh
  // every frame would otherwise serialise its whole scene to keep 600 chars.
  const brief = (root) => {
    let left = 700;
    const open = [];
    const walk = (v) => {
      if (left <= 0) return '…';
      if (v && typeof v === 'object') {
        if (open.includes(v)) return '"[circular]"';
        if (v instanceof Error) v = v.message;
        else if (v instanceof Date) v = isNaN(v) ? null : v.toISOString();
        else if (open.length > 5) return Array.isArray(v) ? '[…]' : '{…}';
      }
      if (typeof v === 'bigint') { left -= 8; return v + 'n'; }
      if (v === null || typeof v !== 'object') {
        const s = JSON.stringify(typeof v === 'string' ? v.slice(0, 700) : v);
        left -= s === undefined ? 0 : s.length;
        return s;
      }
      open.push(v);
      const parts = [];
      const list = Array.isArray(v) || ArrayBuffer.isView(v);
      if (list) {
        for (let i = 0; i < v.length; i++) {
          if (left <= 0) { parts.push('…'); break; }
          parts.push(walk(v[i]) ?? 'null');
          left--;
        }
      } else {
        for (const k in v) {
          if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
          if (left <= 0) { parts.push('…'); break; }
          let s;
          try { s = walk(v[k]); } catch { s = '"[throws]"'; }
          if (s === undefined) continue;
          parts.push(JSON.stringify(k) + ':' + s);
          left -= k.length + 4;
        }
      }
      open.pop();
      return list ? '[' + parts.join(',') + ']' : '{' + parts.join(',') + '}';
    };
    try { return walk(root); } catch { return String(root); }
  };

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level] && console[level].bind(console);
    if (!orig) continue;
    console[level] = (...args) => { push(level, args.map(fmt).join(' ')); orig(...args); };
  }

  addEventListener('error', (e) => {
    const el = e.target;
    if (el && el !== window && el.tagName) push('resource', el.tagName + ' failed to load: ' + (el.src || el.href || '?'));
    else push('exception', (e.message || 'error') + ' @ ' + (e.filename || '?') + ':' + (e.lineno || 0));
  }, true);

  addEventListener('unhandledrejection', (e) => {
    push('rejection', (e.reason && e.reason.message) || fmt(e.reason));
  });

  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = async (...args) => {
      const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '?';
      try {
        const res = await origFetch(...args);
        if (!res.ok) push('http', res.status + ' ' + url);
        return res;
      } catch (err) {
        push('neterr', url + ' — ' + err.message);
        throw err;
      }
    };
  }

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.addEventListener('load', () => { if (this.status >= 400) push('http', this.status + ' ' + url); });
    this.addEventListener('error', () => push('neterr', String(url)));
    return origOpen.call(this, method, url, ...rest);
  };
})()`;
