import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { CDP, cdpHttp } from './cdp.mjs';
import { isAlive, listSessions, sessionProfile, terminateBrowser } from './gc.mjs';
import { leaseDir, leaseHeld, tryAcquireAt } from './lock.mjs';
import { BASE, readStateAt, writeStateAt } from './paths.mjs';
import { stopServe } from './serve.mjs';

/**
 * `browsin lease -- <command>`: the caller asks for *a* browser, browsin picks which.
 *
 * A session name is a browser, so a caller that invents a name per task opens a
 * browser per task: one conversation left 12 up while never using more than 4 at
 * once, each rendering a 3D scene for nobody. Here the names are ours. Each
 * conversation has a pool of POOL_MAX slots; a lease takes a free one (a browser
 * already up first), waits when all are busy, runs the command with
 * BROWSIN_SESSION set to the slot, and gives it back blank, however it ended.
 *
 * A slot is held through a lock file with the pid of this process, the scheme of
 * the session lock, so a lease killed with -9 frees its slot. It lives outside
 * the session dir (`<BASE>/.leases/<slot>/`): `down` and the collector remove that
 * dir. The `dirty` file beside it says the last holder never cleaned up.
 */
const numEnv = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
const POOL_MAX = numEnv('BROWSIN_POOL_MAX', 4);
const WAIT_MS = 600_000;
// Not `shader_cache`: every lease would compile the same shaders again.
const STORAGE = 'cookies,file_systems,indexeddb,local_storage,websql,service_workers,cache_storage';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const note = (s) => process.stderr.write(`note  ${s}\n`);

const poolName = () => {
  const e = process.env;
  const owner = e.BROWSIN_POOL || e.PI_SESSION_ID || e.CLAUDE_CODE_SESSION_ID || e.TERM_SESSION_ID || 'default';
  return `pool-${createHash('sha1').update(owner).digest('hex').slice(0, 8)}`;
};

const isPage = (t) => t.type === 'page' && !t.url.startsWith('devtools://');

/** One new blank tab, every other tab closed with its origin's storage. Throws when a tab will not go. */
const blankTabs = async (port) => {
  const old = (await cdpHttp(port, '/json/list')).filter(isPage);
  const fresh = await cdpHttp(port, '/json/new?about:blank', { method: 'PUT' });
  const cdp = await CDP.attach(fresh.webSocketDebuggerUrl, { timeout: 3000, sendTimeout: 5000 });
  try {
    await cdp.send('Network.clearBrowserCookies');
    // Closed first: a page still running could write its storage back.
    for (const t of old) await cdp.send('Target.closeTarget', { targetId: t.id }).catch(() => {});
    const deadline = Date.now() + 3000;
    for (;;) {
      const left = (await cdpHttp(port, '/json/list')).filter((t) => isPage(t) && t.id !== fresh.id);
      if (!left.length) break;
      if (Date.now() > deadline) throw new Error('a tab did not close');
      await sleep(50);
    }
    const origins = new Set(old.map((t) => { try { return new URL(t.url).origin; } catch { return 'null'; } }));
    for (const origin of origins) if (origin !== 'null') await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: STORAGE });
  } finally { cdp.close(); }
};

/**
 * Leaves a slot as a new session would be, with the browser still up. What
 * cannot be cleaned is closed: the next lease starts another.
 */
const resetSlot = async (slot) => {
  const dir = join(BASE, slot);
  if (!existsSync(dir)) return;
  stopServe(dir);
  // A command the caller left behind may still hold the session for a moment.
  let release = null;
  for (let i = 0; i < 40 && !(release = tryAcquireAt(dir)); i++) await sleep(50);
  try {
    const st = readStateAt(dir);
    for (const d of ['record', 'film']) rmSync(join(dir, d), { recursive: true, force: true });
    rmSync(join(dir, 'sleep-cookies.json'), { force: true });
    let up = isAlive(st.pid) && !!st.port && !st.headed;
    if (up && !release) up = false; // still being driven: only closing it is safe
    if (up) { try { await blankTabs(st.port); } catch { up = false; } }
    if (up) {
      writeStateAt(dir, { targetId: null, viewport: null, win: null, keepAwake: false, frozen: false, recording: null, asleep: null, lastUsed: Date.now() });
    } else if (!isAlive(st.pid) || await terminateBrowser(st.pid, sessionProfile({ dir }))) {
      rmSync(join(dir, 'state.json'), { force: true });
    }
  } finally { release?.(); }
};

/** Takes a free slot without waiting; a slot whose browser is up goes first. */
const takeSlot = (pool, max) => {
  const up = new Set(listSessions().filter((s) => s.alive).map((s) => s.name));
  const slots = Array.from({ length: max }, (_, i) => `${pool}-${i + 1}`).sort((a, b) => up.has(b) - up.has(a));
  for (const slot of slots) {
    mkdirSync(leaseDir(slot), { recursive: true });
    const free = tryAcquireAt(leaseDir(slot));
    if (free) return { slot, free };
  }
  return null;
};

const run = (cmd, env) => new Promise((resolve, reject) => {
  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env });
  // The lease outlives the command by the time it takes to clean up, so a
  // signal goes to the command and the exit comes from it.
  let killer = null;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      child.kill(sig);
      killer ??= setTimeout(() => child.kill('SIGKILL'), 5000);
    });
  }
  const done = (fn, v) => { clearTimeout(killer); fn(v); };
  child.on('error', (err) => done(reject, new Error(err.code === 'ENOENT' ? `command not found: ${cmd[0]}` : err.message)));
  child.on('exit', (code, sig) => done(resolve, sig ? 128 + (constants.signals[sig] || 0) : code));
});

export const cmdLease = async (args) => {
  const cmd = args._;
  if (!process.argv.includes('--') || !cmd.length) throw new Error('usage: browsin lease [--max N] [--timeout ms] -- <command…>');
  // Already inside a lease (a script that leases itself, called by another): same browser.
  const held = process.env.BROWSIN_LEASE;
  if (held && held === process.env.BROWSIN_SESSION && leaseHeld(held)) return { code: await run(cmd, process.env) };

  const max = Math.max(1, Number(args.max) || POOL_MAX);
  const waitMs = Number(args.timeout) || WAIT_MS;
  const pool = poolName();
  const start = Date.now();
  let got = takeSlot(pool, max);
  if (!got) note(`all ${max} browsers of this conversation are busy — waiting for one`);
  while (!got) {
    if (Date.now() - start > waitMs) throw new Error(`no browser became free in ${waitMs}ms (${max} busy) — --timeout ms waits longer`);
    await sleep(250);
    got = takeSlot(pool, max);
  }
  const { slot, free } = got;
  const dirty = join(leaseDir(slot), 'dirty');
  try {
    if (existsSync(dirty)) await resetSlot(slot); // the last holder was killed before it could
    writeFileSync(dirty, String(process.pid));
    const env = { ...process.env, BROWSIN_SESSION: slot, BROWSIN_LEASE: slot };
    delete env.BROWSIN_PORT; // one fixed port cannot serve a pool
    try { return { code: await run(cmd, env) }; }
    finally {
      await resetSlot(slot);
      rmSync(dirty, { force: true });
    }
  } finally { free(); }
};
