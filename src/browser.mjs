import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { CDP, cdpHttp } from './cdp.mjs';
import { COLLECTOR } from './collector.mjs';
import { QUERY } from './query.mjs';
import { ensureDirs, findBinary, readState, writeState, AWAKE_MIN, FREEZE_S, STILL_S, PORT, PROFILE, ROOT, STATE_FILE, SESSION, OWNER } from './paths.mjs';
import { gc, gcDue, isAlive, listSessions } from './gc.mjs';
import { acquireSessionLock } from './lock.mjs';
import { spawnJanitor } from './janitor.mjs';
import { GLHOOK } from './webgl.mjs';
import { takeSleepCookies, thawPages } from './rest.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Notes about the browser itself go to stderr: `js`/`text`/`--json` own stdout. */
const note = (msg) => process.stderr.write(`note  ${msg}\n`);

/**
 * One browser per session means two commands must not drive it at once: in a
 * cold start both would spawn a browser (the "two browsers" bug), and even warm
 * they would interleave navigation and screenshots. Every browser command takes
 * this lock on its first `launch` and holds it until the process exits, so a
 * parallel invocation queues. Reentrant within the process — `check` opens two
 * connections, `connect` is called by every command.
 */
let lockRelease = null;
const ensureSessionLock = async () => {
  if (lockRelease) return;
  lockRelease = await acquireSessionLock();
  process.once('exit', () => {
    // Idle time counts from the end of a command, not from its start: a long
    // `wait` or `perf` must not be paused the moment it returns.
    try { if (readState().pid) writeState({ lastUsed: Date.now() }); } catch { /* exiting */ }
    try { lockRelease?.(); } catch { /* exiting */ }
  });
};

const probe = async (port) => {
  try { return await cdpHttp(port, '/json/version', { timeout: 700 }); } catch { return null; }
};

/** Can a browser bind this port? Asked by binding it — an `lsof` costs 50x more. */
const portTaken = (port) => new Promise((resolve) => {
  const srv = createServer();
  srv.once('error', () => resolve(true));
  srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => resolve(false)));
});

const waitExit = async (pid, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid) && Date.now() < deadline) await sleep(10);
  return !isAlive(pid);
};

/** The pid listening on a CDP port, asked of the OS instead of of state.json. */
const portOwner = (port) => {
  for (const args of [['-t', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], ['-t', `-i:${port}`]]) {
    try {
      const out = execFileSync('lsof', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const pid = Number(out.trim().split(/\s+/)[0]);
      if (pid) return pid;
    } catch { /* lsof missing, or nobody listening */ }
  }
  return null;
};

/**
 * The port is Chrome's own pick (`--remote-debugging-port=0`), read from the file
 * it writes in *our* profile. A port chosen by us could be lost in a race: two
 * sessions starting together both saw it free, the loser's browser stayed up
 * without it, and its commands silently drove the winner's page.
 */
const PORT_FILE = join(PROFILE, 'DevToolsActivePort');
const activePort = () => {
  try { return Number(readFileSync(PORT_FILE, 'utf8').split('\n')[0]) || null; } catch { return null; }
};

/** This session's port: the one state.json remembers, else the one its browser wrote down. */
const homePort = () => readState().port || activePort() || PORT;

/**
 * Does this pid belong to *this* session — i.e. is it a Chrome running on our
 * throwaway profile? Hashed ports can collide between sessions, and adopting
 * (or killing) by port alone would bring the old shared-browser bug back in
 * miniature. Same verification the kit's disposeBrowser performs.
 */
const isOurs = (pid) => {
  if (!pid) return false;
  try {
    const args = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return args.includes(`--user-data-dir=${PROFILE}`);
  } catch { return false; }
};

/**
 * Inside a macOS sandbox (an agent harness that runs its tools under Seatbelt)
 * Chromium cannot apply its own sandbox to its children: they die with
 * "sandbox initialization failed", and the first CDP command loses its socket.
 * `BROWSIN_NO_SANDBOX=1` forces the fallback; `connect` also switches to it by
 * itself, once, when a fresh browser dies that way, and the session remembers.
 */
const noSandboxForced = () => /^(1|true|yes)$/i.test(process.env.BROWSIN_NO_SANDBOX || '');

/** `1/true/yes/on` → true, `0/false/no/off` → false, unset/other → null. */
const envFlag = (name) => {
  const v = process.env[name] || '';
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (/^(0|false|no|off)$/i.test(v)) return false;
  return null;
};
const MAC = process.platform === 'darwin';

/**
 * GPU is a launch-time property of the browser, not of a command. On macOS it is
 * on by default: `--disable-gpu` put WebGL on SwiftShader, so a Three.js game
 * measured 10x slower than it is and rendered differently. ANGLE on Metal works
 * in the headless shell (no window, no display needed). Elsewhere it stays off
 * unless asked — the Linux flags are a best guess, `BROWSIN_GPU_FLAGS` replaces
 * them. `--no-gpu` / `BROWSIN_GPU=0` is the old SwiftShader behaviour, kept
 * WebGL-capable with `--enable-unsafe-swiftshader` (newer Chromes refuse the
 * silent software fallback without it).
 */
export const gpuWanted = () => envFlag('BROWSIN_GPU') ?? MAC;
const gpuExplicit = () => envFlag('BROWSIN_GPU') !== null;
export const gpuFlags = (on) => {
  if (!on) return ['--disable-gpu', '--enable-unsafe-swiftshader'];
  if (process.env.BROWSIN_GPU_FLAGS) return process.env.BROWSIN_GPU_FLAGS.split(/\s+/).filter(Boolean);
  return MAC ? ['--use-angle=metal']
    : ['--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--use-angle=vulkan', '--enable-features=Vulkan'];
};

/** The HTTP cache is disabled unless BROWSIN_CACHE=1 (see attachPage). */
export const cacheWanted = () => envFlag('BROWSIN_CACHE') === true;

const DEFAULT_VIEWPORT = { width: 1280, height: 800, dpr: 1 };
const sizeOf = (vp) => `${vp.width}x${vp.height}`;

/** Audio is muted unless asked: a headless game must not play on the user's speakers. */
const audioWanted = () => envFlag('BROWSIN_AUDIO') === true;

/** What a running browser was actually started with, read from its argv (adopted ones too). */
export const launchFlags = (pid) => {
  let args = '';
  try { args = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
  const angle = /--use-angle=(\S+)/.exec(args)?.[1];
  return { gpu: !/--disable-gpu(\s|$)/.test(args), angle: angle || null, muted: /--mute-audio(\s|$)/.test(args) };
};

/**
 * Starts the headless shell if it is not already listening. Idempotent within
 * the session; two sessions never adopt each other, because each probes its
 * own port. Runs the GC before spawning — that is exactly when a dead session's
 * memory matters; with the browser already up, only when none ran in 5 min (the
 * janitor covers the rest).
 */
export const launch = async ({ headed = false, noSandbox = false } = {}) => {
  await ensureSessionLock();
  // The GC only runs when a CLI command does — without a janitor, the last
  // browser whose harness died outlives the machine's patience. Spawn one per
  // base (it self-deduplicates by lock and exits when nothing is left to reap).
  spawnJanitor();

  const state = readState();
  const home = homePort();
  let running = state.asleep ? null : await probe(home);
  const warm = running && isAlive(state.pid);
  if (!warm || gcDue()) await gc();
  if (warm) {
    const wantGpu = gpuWanted();
    const wantAudio = audioWanted();
    const mismatch = (gpuExplicit() && state.gpu !== undefined && state.gpu !== wantGpu)
      || (envFlag('BROWSIN_AUDIO') !== null && state.muted !== undefined && state.muted === wantAudio);
    if (mismatch) {
      // --gpu/--no-gpu/--audio asked for a browser started otherwise: those are
      // process flags, so relaunch on the same profile (the page is lost; the
      // viewport and the sandbox fallback are kept).
      await shutdown();
      writeState({ port: home, viewport: state.viewport, noSandbox: state.noSandbox, keepAwake: state.keepAwake });
      running = null;
    } else if (!headed && state.headed) {
      // A window opened by `login` must not silently drive a normal command.
      // Close it and fall through to a headless relaunch on the same profile:
      // cookies persist, the user's screen is freed, and a plain command is
      // actually headless.
      await shutdown();
      running = null;
    } else {
      // Our own record of a browser we spawned.
      return { started: false, port: home, version: running.Browser };
    }
  }
  if (running) {
    // State may have vanished while the browser lived: re-record the pid, or
    // `down` and the GC will never be able to account for it. But only if the
    // port really is held by a browser on OUR profile — a colliding session's
    // browser must never be adopted.
    const owner = portOwner(home);
    if (isOurs(owner)) {
      const f = launchFlags(owner);
      // Nothing remembers whether its pages were paused: resume them to be sure.
      writeState({ pid: owner, port: home, adopted: true, frozen: 'unknown', ...(f ? { gpu: f.gpu, muted: f.muted } : {}) });
      return { started: false, port: home, version: running.Browser };
    }
    // Not ours: a stale port that another browser now holds.
  }

  ensureDirs();
  const bin = findBinary({ needsWindow: headed });
  const gpu = gpuWanted();
  const muted = !audioWanted();
  const vp = state.viewport || DEFAULT_VIEWPORT;
  // BROWSIN_PORT pins it by hand; a pinned port that is taken walks forward.
  let pinned = process.env.BROWSIN_PORT ? PORT : 0;
  for (let attempt = 0; attempt < 20; attempt++, pinned &&= pinned + 1) {
    if (pinned && (await portTaken(pinned))) continue;
    rmSync(PORT_FILE, { force: true });

    const args = [
      `--remote-debugging-port=${pinned}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      // Headed Chromium encrypts cookies with a Keychain key the headless shell
      // cannot read: without this, a `login` is silently lost on the headless
      // relaunch. The mock key is shared by both builds (and skips the prompt).
      '--use-mock-keychain',
      ...gpuFlags(gpu),
      // One helper process less per browser. Only where gpuFlags passes no
      // --enable-features of its own: the last one on the line wins.
      ...(bin.shell && !gpuFlags(gpu).some((f) => f.startsWith('--enable-features')) ? ['--enable-features=NetworkServiceInProcess2'] : []),
      '--hide-scrollbars',
      ...(bin.shell ? [`--window-size=${vp.width},${vp.height}`] : []),
      ...(muted ? ['--mute-audio'] : []),
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      'about:blank',
    ];
    const sandboxOff = noSandbox || noSandboxForced() || !!state.noSandbox;
    if (sandboxOff) args.unshift('--no-sandbox');
    // A full Chromium build would otherwise open a real window on the user's screen.
    if (!bin.shell && !headed) args.unshift('--headless=new');

    const child = spawn(bin.path, args, { detached: true, stdio: 'ignore' });
    // Without this, an unspawnable binary throws an unhandled 'error' event and
    // the user gets a Node stack trace instead of the actual problem.
    child.on('error', () => {});
    child.unref();
    writeState({
      pid: child.pid, port: pinned || null, binary: bin.path, headlessShell: bin.shell, headed,
      startedAt: Date.now(), lastUsed: Date.now(), frozen: false, adopted: false,
      noSandbox: sandboxOff, gpu, muted, win: bin.shell ? sizeOf(vp) : null,
    });

    for (const t0 = Date.now(); Date.now() - t0 < 15000;) {
      await sleep(20);
      const port = activePort() || pinned;
      const v = port ? await probe(port) : null;
      if (v && !pinned) writeState({ port });
      if (v) return { started: true, port, version: v.Browser, binary: bin.path, shell: bin.shell, noSandbox: sandboxOff };
      if (child.exitCode !== null || child.signalCode) break;
    }
    // The child died. On a pinned port that may be a race with whoever took it;
    // otherwise the binary itself is broken and trying again will not help.
    if (!pinned || !(await portTaken(pinned))) break;
  }
  throw new Error(`${bin.path} did not open a CDP port — is it a Chromium binary?`);
};

/**
 * Which page target a command drives. By default the first page in
 * `/json/list` (newest-first in practice), so a link that opened a tab is where
 * the next command lands. `tabs use N` pins a target id in state.json, which
 * wins while it exists; a pin whose tab vanished falls back to auto and clears
 * itself. `/json/new` only runs when the browser has no page at all.
 */
const pageTarget = async (port) => {
  // Deadline on both calls: fetch alone parks the command forever on a browser
  // that accepts the connection and never answers (see `cdpHttp`).
  const list = await cdpHttp(port, '/json/list');
  const pages = list.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  const pinned = readState().targetId;
  if (pinned) {
    const hit = pages.find((t) => t.id === pinned);
    if (hit) return hit;
    writeState({ targetId: null }); // the pinned tab is gone
  }
  if (pages.length) return pages[0];
  return cdpHttp(port, '/json/new?about=blank', { method: 'PUT' });
};

/** Puts back what `putToSleep` (rest.mjs) saved, on the browser that replaced it. */
const wake = async (cdp, asleep, restore) => {
  const cookies = takeSleepCookies(ROOT);
  if (cookies.length) await cdp.send('Network.setCookies', { cookies }).catch(() => note('the session cookies saved before the sleep could not be restored'));
  writeState({ asleep: null });
  if (!restore || !asleep.url) return;
  const loaded = cdp.once('Page.loadEventFired', { timeout: 15000 }).catch(() => null);
  const nav = await cdp.send('Page.navigate', { url: asleep.url }).catch((err) => ({ errorText: err.message }));
  if (!nav.errorText) await loaded;
  note(`browser was asleep (idle); reopened ${asleep.url}${nav.errorText ? ` — ${nav.errorText}` : ''} — in-page state is gone${asleep.tabs > 1 ? `, ${asleep.tabs - 1} other tab(s) closed` : ''}. --keep-awake prevents it`);
};

/**
 * Brings up the browser, attaches, and restores the state CDP drops when the
 * previous CLI process detached: the viewport override and the log collector.
 */
const attachPage = async (port) => {
  const { frozen } = readState();
  if (frozen) {
    await thawPages(port).catch(() => {});
    writeState({ frozen: false });
    if (frozen === 'still') note(`page stopped drawing after ${STILL_S}s idle, now resumed (rAF stood still, timers went on) — --keep-awake prevents it`);
    if (frozen === true) note(`page was paused after ${FREEZE_S}s idle, now resumed (timers and rAF stood still) — --keep-awake prevents it`);
  }
  const target = await pageTarget(port);
  const cdp = await CDP.attach(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    // ES modules served by a plain static server (python -m http.server) are
    // cached by Chrome: after an edit the agent kept testing the old code until
    // a hard reload. The HTTP cache is off for every command's lifetime —
    // navigation, reload, perf — unless BROWSIN_CACHE=1. Per CDP session, so
    // it has to be re-sent on every attach.
    if (!cacheWanted()) {
      // Small body buffer, same as recordNetwork: a game's assets must not be
      // kept in the browser's memory just because the protocol is listening.
      await cdp.send('Network.enable', { maxTotalBufferSize: 1_000_000 });
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    }
  } catch (err) {
    cdp.close?.();
    throw err;
  }
  return { cdp, target };
};

/** The outermost agent process this command runs under (0: none found; an agent can run another), so the janitor can tell when it is gone. */
const agentPid = () => {
  try {
    const up = new Map(execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(l)).filter(Boolean).map((m) => [Number(m[1]), [Number(m[2]), m[3]]]));
    let found = 0;
    for (let p = process.ppid, n = 0; up.has(p) && n < 40; p = up.get(p)[0], n++) if (/(^|\/)(claude|codex|pi)$/.test(up.get(p)[1])) found = p;
    return found;
  } catch { /* no ps: the idle limits still apply */ }
  return 0;
};

/**
 * `restore: false` is for commands that navigate anyway: a session that was
 * asleep gets its cookies back, but not the page the command would replace.
 */
export const connect = async ({ headed = false, restore = true } = {}) => {
  let launched = await launch({ headed });
  let attached;
  try {
    attached = await attachPage(launched.port);
  } catch (err) {
    // A browser we just started that drops the socket on its very first
    // command is the nested-sandbox crash (see `noSandboxForced`): relaunch
    // once without Chromium's sandbox. Anything else is a real failure.
    if (!launched.started || launched.noSandbox || !/CDP socket/.test(err.message)) throw err;
    const keep = readState();
    await shutdown();
    if (keep.port) writeState({ port: keep.port, viewport: keep.viewport, asleep: keep.asleep, keepAwake: keep.keepAwake });
    launched = await launch({ headed, noSandbox: true });
    attached = await attachPage(launched.port);
  }
  const { cdp, target } = attached;
  const state = readState();
  const vp = state.viewport || DEFAULT_VIEWPORT;
  // Setup goes out in one burst: CDP runs a session's commands in order, so
  // only the last reply is worth waiting for.
  const setup = [];
  const put = (method, params) => { const p = cdp.send(method, params); p.catch(() => {}); setup.push(p); };
  // The console history of a page nobody was attached to pins every object it
  // logged; browsin never reads it (the in-page buffer has the text).
  cdp.send('Runtime.discardConsoleEntries').catch(() => {});
  put('Runtime.enable');
  // A real window sizes itself; forcing the headless viewport on it clips the
  // login page the user has to fill in.
  if (!headed) {
    // The override below lasts as long as this connection. With the window itself
    // at the viewport's size, attaching and detaching stop resizing the page —
    // which made a game reallocate its canvas twice per command.
    if (state.headlessShell && state.win !== sizeOf(vp)) {
      const { windowId } = await cdp.send('Browser.getWindowForTarget').catch(() => ({}));
      if (windowId) {
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width: vp.width, height: vp.height } })
          .then(() => writeState({ win: sizeOf(vp) })).catch(() => {});
      }
    }
    put('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.dpr,
      mobile: !!vp.mobile,
    });
  }

  // Registrations die with the connection, so there is never an old one to remove.
  const hooks = [COLLECTOR, QUERY, GLHOOK].join(';\n');
  put('Page.addScriptToEvaluateOnNewDocument', { source: hooks });
  await Promise.all(setup);
  // lastUsed is what the GC's idle TTL reads — every command is activity.
  const awake = envFlag('BROWSIN_KEEP_AWAKE');
  if (awake && !readState().keepAwake && !process.env.BROWSIN_LEASE) {
    process.stderr.write(`note  --keep-awake: "${SESSION}" now draws nonstop, using CPU, until \`browsin down\`${AWAKE_MIN ? ` or ${AWAKE_MIN} min without a command` : ''} — close it when done\n`);
  }
  const ownerPid = OWNER && (state.owner !== OWNER || state.ownerPid === undefined || (state.ownerPid && !isAlive(state.ownerPid))) ? agentPid() : null; // null: already known
  writeState({ lastUsed: Date.now(), ...(OWNER ? { owner: OWNER } : {}), ...(ownerPid === null ? {} : { ownerPid }), ...(awake === null ? {} : { keepAwake: awake }) });

  // The document already loaded is not covered by the hook above.
  await cdp.eval(`${hooks};0`).catch(() => {});

  // An unanswered confirm()/alert() blocks the renderer forever, and a headless
  // browser has nobody to click it. Always answer, and record that we did.
  const dialogs = [];
  cdp.on((m) => {
    if (m.method !== 'Page.javascriptDialogOpening') return;
    dialogs.push(`${m.params.type}: ${m.params.message}`);
    cdp.send('Page.handleJavaScriptDialog', { accept: true, promptText: '' }).catch(() => {});
  });

  if (state.asleep) await wake(cdp, state.asleep, restore);

  return { cdp, target, viewport: vp, dialogs };
};

/**
 * A browser spawned detached from a background process opens its window
 * behind everything (often off the current Space) — the user never sees the
 * login screen. Activate the app by pid: NSRunningApplication needs no
 * Accessibility permission, unlike System Events.
 */
export const bringToFront = (pid) => {
  if (process.platform !== 'darwin' || !pid) return false;
  const js = `ObjC.import('AppKit');
    const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)});
    a.isNil() ? 'no' : (a.activateWithOptions($.NSApplicationActivateAllWindows | $.NSApplicationActivateIgnoringOtherApps), 'ok')`;
  try {
    return execFileSync('osascript', ['-l', 'JavaScript', '-e', js], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() === 'ok';
  } catch { return false; }
};

export const shutdown = async () => {
  // state.json is a hint, not the truth: ask the OS who owns the port too —
  // but only kill a port owner that is running OUR profile, never a foreign
  // session that happened to collide onto the same hashed port.
  const port = homePort();
  const state = readState();
  const pid = isAlive(state.pid) ? state.pid : (isOurs(portOwner(port)) ? portOwner(port) : null);
  let killed = false;
  if (isAlive(pid)) {
    try { process.kill(pid, 'SIGTERM'); killed = true; } catch { /* raced */ }
  }
  // Long enough for Chrome to flush the profile (a login's cookies) when busy.
  if (pid && !(await waitExit(pid, 3000))) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } await waitExit(pid, 1000); }
  rmSync(STATE_FILE, { force: true });
  takeSleepCookies(ROOT);
  return killed;
};

/** `down --all`: every session's browser, not just ours. Returns session names. */
export const shutdownAll = async () => {
  const victims = [];
  const pids = [];
  for (const s of listSessions()) {
    const pid = s.alive ? s.pid : (s.state?.port ? portOwner(s.state.port) : null);
    if (pid && isAlive(pid)) {
      try { process.kill(pid, 'SIGTERM'); victims.push(s.name); pids.push(pid); } catch { /* raced */ }
    }
    rmSync(s.stateFile, { force: true });
    takeSleepCookies(s.dir);
  }
  const deadline = Date.now() + 3000;
  for (const pid of pids) {
    if (!(await waitExit(pid, Math.max(0, deadline - Date.now())))) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
  return victims;
};

export const status = async () => {
  const state = readState();
  const port = homePort();
  const version = await probe(port);
  // A browser up without a pid in state is the orphan case; resolve it so the
  // report names a process the user (and `down`) can actually act on.
  const owner = portOwner(port);
  const ours = isAlive(state.pid) || isOurs(owner);
  const pid = isAlive(state.pid) ? state.pid : (ours ? owner : null);
  return { ...state, pid, up: !!version && ours, browser: version?.Browser || null, port, session: SESSION };
};
