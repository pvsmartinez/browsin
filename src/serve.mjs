import { spawn, execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * `browsin serve <dir>`: a static server for the session, so an agent testing a
 * Three.js game does not start its own `python3 -m http.server` (one per agent,
 * once refused by the permission system, and caching ES modules across edits).
 *
 * Tiny on purpose — node:http, no dependency, one process per session:
 *  - `Cache-Control: no-store` on every response: an edit is live on the next load.
 *  - The MIME types a web game needs (.mjs, .wasm, .glb, .ktx2…), and byte
 *    ranges, which <audio>/<video> seek with.
 *  - Bound to 127.0.0.1. Never serves outside its directory.
 *  - It dies with the session: `down` stops it, and it exits by itself when its
 *    `serve.json` disappears (the gc reaped the session, `down --all`) or after
 *    the idle TTL with no request — no janitor needed to find it.
 */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/csv',
  '.xml': 'application/xml', '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream', '.ktx2': 'image/ktx2', '.basis': 'application/octet-stream',
  '.hdr': 'application/octet-stream', '.exr': 'application/octet-stream',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
};

const argvVal = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

/* ----------------------------------------------------------- server process */

const runServer = async () => {
  // Only the server process pays for loading node:http.
  const { createServer } = await import('node:http');
  const dir = resolve(argvVal('--dir'));
  const file = argvVal('--file');
  const ttlMs = Number(argvVal('--ttl') || 60) * 60000;
  let last = Date.now();

  const server = createServer((req, res) => {
    last = Date.now();
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
    catch { res.writeHead(400).end(); return; }
    let path = normalize(join(dir, rel));
    if (path !== dir && !path.startsWith(dir + sep)) { res.writeHead(403).end(); return; }
    let st;
    try { st = statSync(path); } catch { res.writeHead(404, { 'Cache-Control': 'no-store' }).end('404'); return; }
    if (st.isDirectory()) {
      if (!rel.endsWith('/')) { res.writeHead(301, { Location: `${rel}/` }).end(); return; }
      const index = join(path, 'index.html');
      if (existsSync(index)) { path = index; st = statSync(index); }
      else {
        const names = readdirSync(path).map((n) => `<li><a href="${encodeURI(n)}">${n.replace(/</g, '&lt;')}</a></li>`);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
          .end(`<!doctype html><title>${rel}</title><ul>${names.join('')}</ul>`);
        return;
      }
    }
    const headers = {
      'Content-Type': MIME[extname(path).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes',
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0, end = st.size - 1, code = 200;
    if (range && st.size) {
      start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end(); return; }
      code = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['Content-Length'] = st.size ? end - start + 1 : 0;
    res.writeHead(code, headers);
    if (req.method === 'HEAD' || !st.size) { res.end(); return; }
    createReadStream(path, { start, end }).on('error', () => res.destroy()).pipe(res);
  });

  server.listen(Number(argvVal('--port') || 0), '127.0.0.1', () => {
    const { port } = server.address();
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, port, dir, startedAt: Date.now() }));
    renameSync(tmp, file);
  });
  server.on('error', (err) => { process.stderr.write(`${err.message}\n`); process.exit(1); });

  // Leave when the session no longer names us, or nobody asked for anything in a TTL.
  setInterval(() => {
    // Only a missing file means the session is over; a read that failed for
    // another reason (no descriptors left on a busy machine) proves nothing.
    let mine = false;
    try { mine = JSON.parse(readFileSync(file, 'utf8')).pid === process.pid; } catch (err) { mine = err?.code !== 'ENOENT'; }
    if (mine && Date.now() - last < ttlMs) return;
    if (mine) rmSync(file, { force: true });
    process.exit(0);
  }, Number(process.env.BROWSIN_SERVE_POLL_MS || 3000)).unref();
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runServer();

/* --------------------------------------------------------------- control */

const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

/** Our server, proven by its argv — a reused pid is never killed. */
const isServer = (pid, file) => {
  try {
    const args = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return args.includes('serve.mjs') && args.includes(file);
  } catch { return false; }
};

const readServe = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

/** The session's live server, `{ pid, port, dir, url }`, or null. */
export const serveInfo = (root) => {
  const file = join(root, 'serve.json');
  const s = readServe(file);
  if (!s || !alive(s.pid)) return null;
  return { ...s, url: `http://127.0.0.1:${s.port}/` };
};

export const stopServe = (root) => {
  const file = join(root, 'serve.json');
  const s = readServe(file);
  rmSync(file, { force: true });
  if (s && alive(s.pid) && isServer(s.pid, file)) { try { process.kill(s.pid, 'SIGTERM'); return true; } catch { /* raced */ } }
  return false;
};

/**
 * Serves `dir` for this session: reuses the running server when it already
 * serves that directory (and port, if one was asked), else replaces it. A new
 * server keeps the previous port when it can, so URLs (and the page origin's
 * localStorage) stay put across `serve` calls.
 */
export const ensureServe = async (root, dir, { port, ttlMin = 60 } = {}) => {
  const abs = resolve(dir);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`serve: not a directory: ${dir}`);
  const cur = serveInfo(root);
  if (cur && cur.dir === abs && (!port || Number(port) === cur.port)) return { ...cur, reused: true };
  const prevPort = cur?.port;
  stopServe(root);
  const file = join(root, 'serve.json');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // An explicit port is never silently replaced; otherwise the old one, then any.
  const candidates = port ? [Number(port)] : [prevPort, 0].filter((v) => v !== undefined);
  for (const p of candidates) {
    const child = spawn(process.execPath, [join(import.meta.dirname, 'serve.mjs'),
      '--dir', abs, '--port', String(p), '--file', file, '--ttl', String(ttlMin)],
    { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    for (let i = 0; i < 50; i++) {
      await sleep(60);
      const s = readServe(file);
      if (s?.pid === child.pid) return { ...s, url: `http://127.0.0.1:${s.port}/`, reused: false };
      if (child.exitCode !== null) break;
    }
    try { process.kill(child.pid, 'SIGTERM'); } catch { /* gone */ }
  }
  throw new Error(`serve: could not listen${port ? ` on port ${port} (in use?)` : ''}`);
};
