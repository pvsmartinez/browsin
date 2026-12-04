/**
 * HTTP fixture for the `check --fail-on` (QA gate) cases: real status codes,
 * late API failures, aborted and never-ending requests — none of which a
 * file:// page can produce. Listens on an ephemeral port on 127.0.0.1 and
 * prints it as the first line of stdout. Runs until signaled.
 *
 * Every page mounts like a SPA: #root is empty until a timer fills it, so the
 * gate's --wait condition (`#root` has children) is the React mount.
 */
import { createServer } from 'node:http';

// A second origin (another port) for the cross-origin cases: a credentialed
// JSON POST to it is preceded by a CORS preflight (OPTIONS), answered at once,
// after 300 ms (/api/slowsheet) or never (/api/hangsheet).
const api = createServer((req, res) => {
  const cors = { 'access-control-allow-origin': req.headers.origin || '*', 'access-control-allow-credentials': 'true' };
  if (req.method === 'OPTIONS') {
    if (req.url.startsWith('/api/hangsheet')) return;
    // Max-Age 0: no preflight cache, so every run of a case sends one.
    const answer = () => res.writeHead(200, { ...cors, 'access-control-allow-methods': 'POST',
      'access-control-allow-headers': 'content-type', 'access-control-max-age': '0' }).end();
    if (req.url.startsWith('/api/slowsheet')) setTimeout(answer, 300); else answer();
    return;
  }
  res.writeHead(200, { ...cors, 'content-type': 'application/json' });
  res.end('{"ok":true}');
});
await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
const API = `http://127.0.0.1:${api.address().port}`;

// The page side of the cross-origin cases, as source: post(path, signal?).
const post = `((path, signal) => fetch('${API}/api/' + path + '?' + Math.random(), { method: 'POST',
  credentials: 'include', headers: { 'content-type': 'application/json' }, body: '{}', signal }))`;

const page = (title, afterMount = '', head = '') => `<!doctype html><meta charset=utf-8><title>${title}</title>${head}
<div id=root></div>
<script>
  setTimeout(() => {
    document.getElementById('root').innerHTML = '<p>montou ${title}</p>';
    ${afterMount}
  }, 150);
</script>`;

const PAGES = {
  '/clean': page('clean', "fetch('/api/ok');"),
  // The API answers 500 after 1.2 s, after the mount: only a settle window that
  // waits for in-flight requests sees it, and the render that throws on it.
  '/late': page('late', `fetch('/api/slow500').then((r) => {
    if (!r.ok) { console.error('api falhou ' + r.status); setTimeout(() => { throw new Error('late boom'); }); }
  });`),
  '/noise': page('noise', '', '<img src="/noise.png">'),
  '/abort': page('abort', `const c = new AbortController();
    fetch('/api/slowok', { signal: c.signal }).catch(() => {}); c.abort();`),
  // Port 1 is on Chrome's unsafe list: the request fails in the network layer, no status.
  '/netfail': page('netfail', "fetch('http://127.0.0.1:1/recusado').catch(() => {});"),
  '/stream': page('stream', "fetch('/api/stream');"),
  // Logs and throws, then replaces itself before the mount: the errors belong
  // to a document that is gone by the time anyone could drain it.
  '/redirect': `<!doctype html><meta charset=utf-8><title>redirect</title><script>
    console.error('erro antes do redirect');
    setTimeout(() => { throw new Error('boom antes do redirect'); });
    setTimeout(() => location.replace('/clean'), 30);
  </script>`,
  // Same, but it replaces itself with its own URL and the second load mounts:
  // a flag in sessionStorage flips on every load, so every open AND every
  // reload of /bounce logs, throws and redirects before the page you end on.
  '/bounce': `<!doctype html><meta charset=utf-8><title>bounce</title><div id=root></div><script>
    if (!sessionStorage.getItem('bounced')) {
      sessionStorage.setItem('bounced', '1');
      console.error('erro antes do bounce');
      setTimeout(() => { throw new Error('boom antes do bounce'); });
      setTimeout(() => location.replace(location.href), 30);
    } else {
      sessionStorage.removeItem('bounced');
      setTimeout(() => { document.getElementById('root').innerHTML = '<p>montou bounce</p>'; }, 150);
    }
  </script>`,
  // Actions: a link whose handler logs before the browser follows it (the
  // error belongs to the document the click left), a button that only logs,
  // and a hover target that logs between commands (hover reads no logs).
  '/clicklog': `<!doctype html><meta charset=utf-8><title>clicklog</title>
    <a id=go href="/clean" onclick="console.error('erro no clique')">ir</a>
    <button id=err onclick="console.error('erro do botão')">erro</button>
    <span id=hov onmouseover="console.error('erro entre comandos')">passe o mouse</span>`,
  // Logs an error from inside the collector's mark(): right at the boundary a
  // command takes when it starts (and again when it drains at the end) — the
  // worst case of an error that lands while the mark's round trip is in
  // flight. Each must be reported once, on its side of the boundary: by an
  // action, whose window includes what came before; by a navigation, only the
  // new document's.
  '/marked': `<!doctype html><meta charset=utf-8><title>marked</title>
    <button id=parado>parado</button>
    <script>
      let n = 0;
      const mark = window.__browsin.mark;
      window.__browsin.mark = () => { console.error('marca #' + (++n)); return mark(); };
    </script>`,
  // A rejection handled late is revoked: not an error.
  '/handled': page('handled', `const p = Promise.reject(new Error('tratada depois'));
    setTimeout(() => p.catch(() => {}), 50);`),
  // 404 headers arrive, then the page aborts the body: the server did answer 404.
  '/abort404': page('abort404', `const c = new AbortController();
    fetch('/api/slowbody404', { signal: c.signal }).then(() => c.abort()).catch(() => {});`),
  // The previous route: logs an error every 20 ms, forever.
  '/noisy': page('noisy', "setInterval(() => console.error('rota anterior'), 20);"),
  // The previous route: reloads an iframe that 404s, every 20 ms.
  '/iframeloop': page('iframeloop', `const f = document.createElement('iframe');
    document.body.appendChild(f);
    setInterval(() => { f.src = '/sumiu?' + Math.random(); }, 20);`),
  // A credentialed JSON POST to the other origin: preflight, then the POST.
  '/cors': page('cors', `${post}('sheet')`),
  // React StrictMode in dev: the first POST is aborted while its preflight is
  // in flight (Chromium then reports nothing more for that preflight), the
  // second one completes.
  '/corsabort': page('corsabort', `const c = new AbortController(); ${post}('slowsheet', c.signal).catch(() => {});
    setTimeout(() => c.abort(), 50); ${post}('slowsheet');`),
  // The API never answers the preflight: both requests are really in flight.
  '/corshang': page('corshang', `${post}('hangsheet').catch(() => {})`),
  '/nomount': '<!doctype html><meta charset=utf-8><title>nomount</title><div id=root></div>',
};

let modVersion = 0;
const server = createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (PAGES[path]) { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGES[path]); return; }
  if (path === '/doc500') { res.writeHead(500, { 'content-type': 'text/html' }); res.end('<title>doc500</title>quebrou'); return; }
  if (path === '/api/ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
  if (path === '/api/slow500') {
    setTimeout(() => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); }, 1200);
    return;
  }
  if (path === '/api/slowok') {
    setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }, 800);
    return;
  }
  if (path === '/api/slowbody404') {
    res.writeHead(404, { 'content-type': 'text/plain' }); res.write('x');
    setTimeout(() => res.end('y'), 1000);
    return;
  }
  // The next document answers slowly, so the previous one keeps running meanwhile.
  if (path === '/slowdoc') { setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGES['/clean']); }, 300); return; }
  // Headers now, body never: a request that stays in flight.
  if (path === '/api/stream') { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('a'); return; }
  // A module the server says to cache for an hour, whose body changes on every
  // fetch — what python -m http.server + an edit look like to Chrome. A cached
  // reload shows the old number; browsin's default (cache off) a new one.
  if (path === '/cached') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>cached</title><div id=root></div><script type=module>import n from "/mod.mjs"; document.getElementById("root").textContent = "v" + n;</script>');
    return;
  }
  if (path === '/mod.mjs') {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=3600' });
    res.end(`export default ${++modVersion};`);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.listen(0, '127.0.0.1', () => {
  console.log(server.address().port);
});
