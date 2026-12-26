import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CDP, cdpHttp } from './cdp.mjs';
import { isAlive, listSessions, terminateBrowser, sessionProfile } from './gc.mjs';
import { leaseHeld, tryAcquireAt } from './lock.mjs';
import { AWAKE_MIN, FREEZE_S, SLEEP_LEASED_MIN, SLEEP_MIN, SLEEP_PRESSURE_MIN, STILL_S, readStateAt, writeStateAt } from './paths.mjs';

/**
 * What an idle browser costs. A page left open keeps rendering with nobody
 * looking: one game page burns a third to a whole CPU core and holds
 * 300 MB–1 GB, most of it in the GPU process, and agents leave a dozen of them
 * between commands. The janitor calls `restPass` to take that back in three steps:
 *
 *  0. still  (idle > STILL_S, and only a page with a canvas that is keeping the
 *     main thread busy) — the window is minimized: rAF and rendering stop,
 *     timers and requests go on. A dashboard an agent gives 30 s to load its
 *     data is not touched; a game nobody is looking at stops costing.
 *  1. pause  (idle > FREEZE_S) — the page is frozen (`Page.setWebLifecycleState`):
 *     timers and rAF stop, the document and its JS state stay as they were.
 *     It outlives the CDP connection, and the next command resumes it.
 *  2. sleep  (idle > SLEEP_MIN, sooner under memory pressure) — the browser
 *     exits. The profile stays; the current URL and the session cookies (which
 *     a browser drops on exit) are saved, and the next command starts a new
 *     browser, puts them back and reopens the URL. In-page state is lost.
 *
 * Both happen under the session lock, so a command never sees them midway. A
 * visible window (login) and an active recording are left alone. `--keep-awake`
 * holds for AWAKE_MIN without a command, then the browser goes to sleep. When the
 * agent process that opened a browser is gone (`ownerPid`), nobody is coming back:
 * it sleeps on the next round, --keep-awake or not.
 */

const COOKIES = 'sleep-cookies.json';

const eachPage = async (port, fn) => {
  const pages = (await cdpHttp(port, '/json/list')).filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  for (const t of pages) {
    const cdp = await CDP.attach(t.webSocketDebuggerUrl, { timeout: 3000, sendTimeout: 5000 });
    try { await fn(cdp, t); } finally { cdp.close(); }
  }
  return pages;
};

/** Stops timers, rAF and rendering of every page of the browser on `port`. */
export const freezePages = (port) => eachPage(port, async (cdp) => {
  // Garbage would otherwise stay allocated for as long as the page is paused.
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
});

/**
 * `active` alone restarts the timers but leaves the page hidden: no rAF, so a
 * game stays still, and so does every page opened in that tab afterwards. Of
 * what was tried (bringToFront, activateTarget), only the window going
 * minimized and back shows it again.
 */
/** Share of the main thread the page used over a short sample, 0 to 1. */
const busy = async (cdp) => {
  const task = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration').value;
  await cdp.send('Performance.enable');
  const [t0, d0] = [performance.now(), await task()];
  await new Promise((r) => setTimeout(r, 400));
  return ((await task()) - d0) / ((performance.now() - t0) / 1000);
};

/** Stops the drawing of pages that draw for nobody. True when it stopped one. */
const stillPages = async (port) => {
  let any = false;
  await eachPage(port, async (cdp) => {
    const { result } = await cdp.send('Runtime.evaluate', { expression: "document.visibilityState === 'visible' && !!document.querySelector('canvas')" });
    if (!result.value || (await busy(cdp)) < 0.05) return;
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    any = true;
  });
  return any;
};

export const thawPages = (port) => eachPage(port, async (cdp) => {
  await cdp.send('Page.setWebLifecycleState', { state: 'active' });
  const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.visibilityState' });
  if (result.value !== 'hidden') return;
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  for (const windowState of ['minimized', 'normal']) await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
});

/** macOS memory pressure: 1 normal, 2 warning, 4 critical. */
const underPressure = () => {
  if (process.platform !== 'darwin') return false;
  try {
    return Number(execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })) >= 2;
  } catch { return false; }
};

const COOKIE_FIELDS = ['name', 'value', 'domain', 'path', 'secure', 'httpOnly', 'sameSite', 'priority', 'sourceScheme', 'sourcePort', 'partitionKey'];

const putToSleep = async (s, state) => {
  const pages = (await cdpHttp(state.port, '/json/list')).filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  const page = pages.find((t) => t.id === state.targetId) || pages[0];
  let cookies = [];
  if (page) {
    const cdp = await CDP.attach(page.webSocketDebuggerUrl, { timeout: 3000, sendTimeout: 5000 });
    try {
      cookies = (await cdp.send('Network.getAllCookies')).cookies.filter((c) => c.session)
        .map((c) => Object.fromEntries(COOKIE_FIELDS.filter((k) => c[k] !== undefined).map((k) => [k, c[k]])));
    } finally { cdp.close(); }
  }
  // Only once everything worth keeping is in hand.
  if (!(await terminateBrowser(state.pid, sessionProfile(s)))) return false;
  if (cookies.length) writeFileSync(join(s.dir, COOKIES), JSON.stringify(cookies), { mode: 0o600 });
  writeStateAt(s.dir, { pid: null, frozen: false, keepAwake: false, targetId: null,
    asleep: { url: page && page.url !== 'about:blank' ? page.url : null, tabs: pages.length, at: Date.now() } });
  return true;
};

/** Session cookies saved by the last sleep; the file is removed as it is read. */
export const takeSleepCookies = (dir) => {
  const file = join(dir, COOKIES);
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return []; } finally { rmSync(file, { force: true }); }
};

/** One round over the live sessions. Returns what it did, for the janitor's log. */
export const restPass = async ({ stillS = STILL_S, freezeS = FREEZE_S, sleepMin = SLEEP_MIN } = {}) => {
  const actions = [];
  if (!stillS && !freezeS && !sleepMin) return actions;
  const idleS = (st) => (Date.now() - (st.lastUsed || Date.now())) / 1000;
  // `--keep-awake` in a pool slot is a wish of the lease, and ends with it.
  const keeps = (s, st) => st.keepAwake && (s.name.startsWith('pool-') ? leaseHeld(s.name) : !lapsed(st));
  // A minute of grace: a command may be running for an agent that has just been replaced.
  const orphan = (st) => !!st.ownerPid && !isAlive(st.ownerPid) && idleS(st) > 60;
  const lapsed = (st) => orphan(st) || (AWAKE_MIN > 0 && idleS(st) > AWAKE_MIN * 60);
  const can = (s, st) => st.pid && st.port && !st.headed && !st.recording && !keeps(s, st);
  const live = listSessions().filter((s) => s.alive && can(s, s.state));
  if (!live.length) return actions;
  let sleepS = sleepMin * 60;
  if (sleepS > SLEEP_PRESSURE_MIN * 60 && live.some((s) => idleS(s.state) > SLEEP_PRESSURE_MIN * 60) && underPressure()) {
    sleepS = SLEEP_PRESSURE_MIN * 60;
  }
  for (const s of live) {
    const limitS = leaseHeld(s.name) ? Math.max(sleepS, SLEEP_LEASED_MIN * 60) : sleepS;
    const over = (st) => idleS(st) > limitS || (!leaseHeld(s.name) && (orphan(st) || (st.keepAwake && lapsed(st))));
    const wants = (st) => (sleepS && over(st) ? 'sleep' : freezeS && (!st.frozen || st.frozen === 'still') && idleS(st) > freezeS ? 'pause'
      : stillS && !st.frozen && st.stillSeen !== st.lastUsed && idleS(st) > stillS ? 'still' : null);
    if (!wants(s.state)) continue;
    const release = tryAcquireAt(s.dir);
    if (!release) continue; // a command is driving it
    try {
      // Re-read under the lock: a command may have come and gone meanwhile.
      const st = readStateAt(s.dir);
      const what = can(s, st) ? wants(st) : null;
      if (what === 'sleep' && (await putToSleep(s, st))) actions.push(`sleep ${s.name} (idle ${Math.round(idleS(st) / 60)} min)`);
      else if (what === 'still') { // looked at once per idle spell
        const stopped = await stillPages(st.port);
        writeStateAt(s.dir, { stillSeen: st.lastUsed, ...(stopped ? { frozen: 'still' } : {}) });
        if (stopped) actions.push(`still ${s.name} (idle ${Math.round(idleS(st))}s)`);
      } else if (what === 'pause') {
        await freezePages(st.port);
        writeStateAt(s.dir, { frozen: true });
        actions.push(`pause ${s.name} (idle ${Math.round(idleS(st))}s)`);
      }
    } catch (err) {
      actions.push(`rest ${s.name} failed: ${err.message}`);
    } finally { release(); }
  }
  return actions;
};
