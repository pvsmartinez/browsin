---
name: browsin
description: See and drive a web page from the terminal with browsin — screenshot, PDF, DOM, console, network, click, upload and download in a headless Chromium with a throwaway profile. Use whenever a task needs visual feedback (dev server, prototype, proposal, slide, landing page), DOM or console-error inspection, or driving an interface.
---

# browsin

A headless browser CLI for coding agents. Plain Node, **zero dependencies**: it starts a
`chrome-headless-shell` with a throwaway profile in `/tmp/browsin/<session>`. One session per agent:
inside pi this is automatic (`PI_SESSION_ID`), so two agents never share a tab. (A caller that already
passes a `BROWSIN_DIR`, such as the pi kit, owns that namespace and stays in the `default` session, in
the flat layout.)

If `browsin` is not on PATH, install it with `scripts/setup.sh` in a checkout of
[browsin](https://gitlab.com/super-company-git/game-tools/browsin) (`--no-browsers` skips the ~550 MB
download and prints the one command to run once; `BROWSIN_BIN_DIR` / `BROWSIN_SKILL_DIRS` move where it
links). `browsin doctor` shows what is in use.

**It never uses the user's Chrome profile.** By default it runs the headless shell, which has no UI
layer: it does not appear on their screen, does not see their cookies, does not open a window. When
the Chrome for Testing builds are missing it falls back to an installed Google Chrome or Chromium,
still on its own profile, and `browsin doctor` warns about it. That isolation is why the tool exists.

## Start with text, not pixels

This is the rule that saves the most, day to day:

```bash
browsin check localhost:5173 --wait 'document.querySelector("#root")?.children.length > 0'
browsin snapshot        # the whole screen in ~250 tokens, with actionable selectors
```

`snapshot` answers "what is on the screen?" by listing every control with a selector that `click` and
`type` accept back. A screenshot costs ~1500 tokens and answers worse — **ask for pixels only when
the question is aesthetic** (spacing, colour, alignment, "does it look bad?").

`snap` defaults to **1x and the viewport** on purpose: `2560x1600` costs 8x the tokens of
`1280x800`. Use `--clip '<CSS selector>'` to crop to the component under discussion.

## Commands

```bash
# navigate and diagnose
browsin check <url|file|dir>     # navigate + problems + network + screenshot, one call (a dir is served)
browsin check <url> --wait '<js>' --fail-on errors --json   # QA gate: exit 2 on problems
browsin open <url|file> · browsin reload [--hard] · browsin back
browsin logs [--all]             # what the page logged BETWEEN commands: console, exceptions, 4xx/5xx…
browsin network [url]            # every request with its status, at protocol level

# understand
browsin snapshot [--onscreen] [--limit N]
browsin dom <selector> [--nth N] [--html N]
browsin text [selector] [--limit N] [--nth N]   # normalised innerText — read the page without pixels
browsin js '<expr>' [--timeout ms] [--limit chars]   # await works; const can be re-declared
browsin js - <<'EOF' … EOF       # script from stdin (or --file x.js): no shell quoting
browsin wait <ms | 'text=Foo' | '#sel' | '<expr>'> [--timeout ms]   # instead of a shell sleep

# capture
browsin snap [--wait '<expr>'] [--clip SEL] [--pad px] [--full] [--jpeg] [--dpr N] [--name X]
browsin pdf [url] [--format a4|a3|letter] [--landscape] [--css-page-size] [--margin in]
browsin record film [--seconds 3] [--do '<js>'] [--clip SEL] [--count 12] [--format frames|mp4|gif|mp4,frames] [-o path]
browsin record start [--name X] [--fps N] [--quality N] [--max-seconds N]
browsin record status
browsin record stop [-o out.gif|out.mp4|out.jpg] [--width N] [--max-gap s] [--keep-frames]
browsin record cancel

# act
browsin click <sel> · hover <sel> · type <sel> <text> [--enter] [--append]
browsin key <Enter|Tab|Escape|ArrowDown|…> [--mod cmd,shift] [--on SEL]
browsin select <sel> <value|label> · upload <sel> <file…> · download <sel>
browsin drag <from> <to> | browsin drag <sel> --by dx,dy [--steps N]
browsin scroll <y|top|bottom|selector>
browsin tabs [list] · tabs use N · tabs close N · tabs auto   # tabs (popups, target=_blank)

# manage
browsin viewport [1280x800|iphone|ipad|desktop|wide] [--dpr N] [--mobile]
browsin login [url] [--note "why"]  # visible window, to sign in by hand once;
                                    # with --note, an interstitial explains why first
browsin status · browsin doctor · browsin gc · browsin down [--fresh|--all]
browsin remind                   # browsers this conversation left open

# web game (WebGL / Three.js)
browsin lease [--max 4] -- <command…>   # run a script on a free browser, given back blank
browsin serve <dir> [--port N] · serve · serve stop    # no-cache static server; down stops it
browsin perf [url|dir] [--seconds 5] [--trace [-o f.json]]   # fps, frame times, alloc rate, main thread
browsin --gpu|--no-gpu|--audio <command>     # launch flags; a browser started otherwise is relaunched
browsin --keep-awake <command>   # never pause or sleep this session (see "Idle sessions rest")
```

`--settle ms` after `open`, `check`, `reload`, `click`, `key`, `snap` gives an animation or a late render
extra time. An unknown flag is reported on stderr (`note  ignored unknown flag …`), never silently used.

A selector is **CSS** or **`text=Sign in`** (what the user reads — better than guessing a soup of
Tailwind classes). Both pierce **shadow DOM** and **same-origin iframes**.

## A script needs a browser: `browsin lease`

```bash
browsin lease -- node measure.mjs corpo71     # inside, plain `browsin …` commands
```

**Do not pick the browser; ask for one.** A session name *is* a browser, so a name per task
(`BROWSIN_SESSION=measure71`, then `measure72`…) leaves one open per task. `lease` runs the command on a free browser of
this conversation: it reuses an idle one, opens another only when all are busy, and at 4 (`--max N`,
`BROWSIN_POOL_MAX`) waits for one (`--timeout ms`, default 10 min). Run several in parallel freely.

- The command gets its own `BROWSIN_SESSION`; one you exported is ignored. Its exit code comes back.
- At the end, even on error, timeout or Ctrl-C, the browser is taken back **blank**: page, viewport, cookies,
  storage and `--keep-awake` are gone. No `browsin down` needed. So the script must load its own page.
- Exploring step by step (open, look, click, look)? Do not lease: use plain commands. They share this
  conversation's session and the page stays as you left it.
- A script can lease itself; a `lease` inside a `lease` keeps the same browser.

## Idle sessions rest

An open page keeps rendering with nobody looking (a game: up to a whole CPU core, 300 MB–1 GB). So:

- **Idle 12 s, page with a busy canvas → stops drawing.** rAF stands still; timers and requests go on. The next
  command resumes it (`note  page stopped drawing…`). To let an animation or a game run, use `browsin wait <ms>`,
  not `sleep`.
- **Idle 1 min → paused.** Timers, rAF and rendering stop; DOM and JS state stay. The next command
  resumes it and says so (`note  page was paused…`, on stderr).
- **Idle 5 min, or the agent that opened it is gone → asleep.** The browser exits. The next command starts it
  again, restores cookies (session ones too) and viewport, and reopens the URL. **In-page state is lost**
  (game progress, a half-filled form, `window.x`, `sessionStorage`, other tabs).
- Something must keep running or survive while you do other work (a long simulation, a page set up by
  hand)? `browsin --keep-awake <any command>` once; it holds until `down` (or 10 min without a command) and costs up to a CPU core all that time, so close it. For a short run use
  `browsin wait '<done expr>' --timeout 300000`: a page under a command is never paused.
- Done? `browsin down`. It is still the cheapest.
- `note  browsin: browser "x" is still open…` is a reminder about a browser of this conversation. If you opened it and
  are done, run the command it gives; if another agent uses it, leave it.

## Recipes

```bash
# React/Vite app: wait for the mount, or you shoot a blank page
browsin check localhost:5173 --wait 'document.querySelector("#root")?.children.length > 0'

# fill and submit a form (the selectors come from snapshot)
browsin type 'input[type="email"]' someone@example.com
browsin type 'input[type="password"]' secret
browsin key Enter --on 'input[type="password"]' --wait 'location.pathname !== "/"'

# an HTML document to PDF, honouring the document's own @page
browsin pdf ./out/document.html --css-page-size --margin 0 -o document.pdf

# broken on mobile?
browsin viewport iphone && browsin check localhost:5173

# a precise capture: position, the right tab, a clean screenshot
browsin viewport wide && browsin scroll 1650 && browsin click 'text=Features' && browsin snap --name hero

# check that a flow works end to end
browsin click 'text=Example' --wait 'document.querySelectorAll("svg rect").length > 3'
browsin download 'text=Download'

# read the page as text (cheap in tokens; shadow DOM and same-origin iframes work)
browsin text                          # the whole body, capped at 2000 chars
browsin text 'main article' --limit 400
browsin text '.card' --nth 1          # picks one when a selector matches several

# a single component
browsin snap --clip '[data-testid="card"]' --pad 16

# an animated demo without sending the model a series of screenshots
browsin record start --name flow --fps 12
browsin click 'text=Start'
browsin type 'input[name="message"]' 'Hello!'
browsin key Enter --on 'input[name="message"]' --wait 'document.querySelector(".reply")'
browsin record stop -o out/flow.gif --width 960
```

## Web games

```bash
browsin check ./game                 # serves the folder over http (ES modules need it) and opens it
browsin perf --seconds 5             # 4 lines: fps + p50/p95/p99 + frames >25/>50ms with times,
                                     # heap + alloc MB/s + top allocators, main-thread busy %
browsin perf --trace                 # + long tasks, GC pauses, top self-time fns; trace file for DevTools
```

- **GPU is real by default on macOS** (ANGLE Metal, still headless). If `check`/`snapshot`/`perf`
  say `WebGL on SwiftShader`, numbers and looks are wrong: rerun with `--gpu`. `--no-gpu` is the old
  software path. Never launch Chrome by hand for this.
- **Audio is muted** (`--audio` to hear it). **The HTTP cache is off** and `reload` is hard: an edited
  module shows up on the next load. Do not start your own `python3 -m http.server` — use `serve`.
- Do not use `perf` frame numbers from a SwiftShader run; `status` shows `flags gpu …`.

## Real login (a portal that needs an account)

The profile is throwaway, but it lives **on disk** — not in the window. That is what makes the flow
below work, and what agents tend to distrust for no reason:

1. The task lands on a login screen. **Do not type credentials with `type`** and do not ask for a
   password in the chat — tell the user, in one sentence, why you need the window ("I need you to
   sign in to dashboard X; I am opening the browsin window").
2. Open the **visible** window for the user to sign in:

   ```bash
   browsin login https://app.example.com --note "I need you to sign in to dashboard X so I can continue the task."
   ```

   With `--note`, the window first opens on a simple **interstitial** ("browsin login" + the reason +
   a "Continue to <url>" button); the user clicks it and lands on the login screen. Without a URL, the
   interstitial asks them to close the window when done. Use it when the agent runs without the user
   expecting a window to appear on their screen.

3. **Wait for the user's confirmation.** You do not see their window (it is headed, not headless);
   do not guess that they finished — ask. Closing the window does not sign anything out.
4. Carry on headless as usual. The next command relaunches the browser on the **same profile**, already
   signed in:

   ```bash
   browsin check https://app.example.com/dashboard
   ```

The login holds **only for your session** (its profile): other sessions do not see it, a plain `down`
keeps it, and `down --fresh`, the session idling past its TTL (`gc`) or the live-session cap erases it (above
`BROWSIN_MAX_SESSIONS`, default 8, the most idle session is closed with its profile). In Claude Code the
session is the conversation (`CLAUDE_CODE_SESSION_ID`), not the terminal tab. The window is brought to
the front on its own; when macOS does not allow it, the output warns (`warn`) — tell the user to look
for "Google Chrome for Testing" in the Dock. When `doctor` shows `login unavailable`, no windowed browser was
found (a `--shell-only` install and no Chrome on the machine) — run `scripts/install-browsers.sh` to
get the headed Chromium. When `login` shows an installed Chrome, it falls back to it, still on
browsin's profile.

## Watching a movement: `record film`

To judge an animation, a transition or a game action, film it. Do not take a series of `snap`s.

```bash
browsin record film --do 'document.querySelector("#attack").click()' --seconds 2 --clip canvas
```

- **Pick the format you can read.** `frames` (default) is one image with 12 moments and the time under each: open it
  with your image reader. `mp4` is for a model that reads video, or for the user. `--format mp4,frames` gives both.
- `--do` starts the action, and time zero is that moment. Without it, the film starts at once.
- To look closer, film less time or raise `--count`; `--clip SEL` drops the rest of the page.
- `real  N frames filmed · N per second` is what the page drew. If the output says `few frames`, do not judge
  smoothness from the film; use `browsin perf`.
- No permission, no window, no process left behind. `frames` does not need ffmpeg.

## Recording and the context budget

`record start`/`stop` does not film wall-clock time: it captures one keyframe at the start and one at the end of
each visual command. The agent's pause between `click` and `type` does not become video; `--max-gap`
caps each interval at 1 second by default. The result is a file plus a JSON sidecar, never frames in
the output. Prefer it when the deliverable is an animated demo. Do not read each JPEG or the GIF back
into the conversation; check duration and frames with `ffprobe`, and ask for a specific frame's pixels
only when there is an aesthetic doubt. `record stop` needs `ffmpeg`; `record cancel` and `down` discard
an active recording.

## QA gate: `check --fail-on`

For a `make qa` or any pipeline that walks routes and needs a machine verdict:

```bash
BROWSIN_SESSION=qa browsin check localhost:5173/experiments \
  --wait 'document.querySelector("#root")?.children.length > 0' \
  --fail-on errors --json --name experiments --ignore 'favicon\.ico$'
```

- **Exit:** `0` clean · `2` the page failed the gate (or never loaded) · `1` browsin itself could not
  run (bad flag, no browser). Without `--fail-on`, `check` exits `0` as always.
- **`--fail-on`** `errors` (all) or a comma list of `exceptions` (uncaught errors and unhandled
  rejections), `console` (`console.error` and a failed `console.assert`), `network` (HTTP ≥ 400 or a network failure, with URL and
  status; a request **canceled before its response** — AbortController, React StrictMode — does not
  count; a 4xx/5xx response counts even if the page then aborts its body), `wait`
  (`--wait` never became true).
- **`--settle ms`** (default `1000` with `--fail-on`, else `0`): after the mount, watch that long, then
  until the requests in flight finish (bounded by `--timeout`). That is what catches an API that 500s
  after the mount and the render that throws on it. Still in flight at the end (a stream, a long
  poll) goes to `pending`, which does not fail the gate.
- **`--ignore REGEX`** (repeatable) drops a request whose URL matches, or an exception/console error
  whose message matches (and the settle does not wait for an ignored request); the dropped counts are
  in `ignored`.
- **`--json`** prints one object: `ok`, `target`, `url`, `title`, `failOn`, `wait {expr, ok}`, `error`
  (navigation failure such as `net::ERR_CONNECTION_REFUSED`, else `null`), `exceptions[{kind,
  message}]`, `consoleErrors[{message}]`, `failedRequests[{method, url, type, status, error}]`,
  `pending[{method, url, type}]`, `ignored{…}`, `requests`, `warnings`, `notes`, `dialogs`,
  `timing{totalMs, settleMs}`, `shot`. On exit `1`, stdout has `{"ok": false, "error": "…", "fatal": true}`.
- Pass `--name <route>` per route (else every shot overwrites `check.png`) and give the gate its own
  `BROWSIN_SESSION`, with a `browsin down` at the end.

## Traps

- **Waiting is the hard problem, not capturing.** `open`/`check` already wait, for a bounded time
  (up to 1.5 s), for the body to stop being empty — enough for many SPAs to escape the blank
  screenshot. When the app has its own marker, `--wait '<expr>'` is always better
  (`--wait 'document.querySelector("#root")?.children.length > 0'`); `--no-wait` turns the automatic
  wait off (a canvas-only app, a genuinely empty page). `check` warns when the page is still empty.
- **A selector did not match? The error teaches.** `no match` comes with a hint: zero matches suggests
  addressing by what the user reads (`click 'text=Sign in'`); several matches say how many and point
  to `--nth N` (0-based). Prefer `text=` to guessing a framework-generated class.
- **`text` normalises whitespace** (blank lines disappear) and truncates at 2000 chars by default
  (`--limit N` for more or less) — on purpose: reading a page costs tokens.
- **A logged-in portal has its own recipe.** See "Real login" above: `browsin login <url>` opens a
  **visible** window for the user to sign in by hand, once; the cookie stays in browsin's profile (on
  disk) and every later headless command inherits it. The first ordinary command after `login`
  **closes the window** and relaunches headless on the same profile — the page goes back to
  `about:blank`, so navigate again. Never ask for the user's credentials, never type them with `type`,
  never look for them in project files.
- **`viewport --dpr` ≠ `snap --dpr`.** The first is the `devicePixelRatio` the *page* sees (media
  queries, `srcset`); the second is the density of the output file.
- **A viewport `snap` does not reflow the page.** The default screenshot (the visible area) does not
  use `captureBeyondViewport`, so it triggers no resize — apps that redraw on resize (canvas, Blockly)
  stay intact. `--clip`/`--full` need it to render what is off screen, and then the page is laid out
  again once.
- **A repeated log line is printed once with its count** (`×312`), 40 distinct lines at most (`logs --all`
  lifts the limit).
- **`x is not defined` in `js`** usually means the name lives in a module or bundle, not in `window`:
  expose it in the page (`window.game = game`) or `await import('/src/x.js')`.
- **`logs` drains** — reading twice does not repeat. `click`/`key`/`type` also drain when they report.
- **An error logged right before a redirect is not lost.** `open`, `reload`, `check` and the actions
  (`click`, `key`, `type`, `js`, `upload`, `drag`, `download`, `pdf`) take exceptions and
  `console.error` from the protocol, which outlives the document: what a page logs before it replaces
  itself (an auth bounce, the link a click followed, the form an Enter submitted) shows in that
  command's own report. Only `logs` reads just the in-page buffer — what happened between commands —
  and that buffer dies with the document.
- **`--clip 'text=…'` takes the smallest element with that text**, almost always smaller than the box
  you wanted. For a screenshot, use the container's CSS selector (or `--pad`).
- **`--nth` goes outside the selector**, but if you paste the whole snapshot line
  (`'text=Sign in --nth 1'`) browsin splits it itself — the same as `--nth 1`.
- **Tabs:** `target=_blank`/popups. By default the next command follows the newest tab; to stay on a
  specific tab use `browsin tabs` (list) and `browsin tabs use N` (pin); `browsin tabs close N` closes
  one and `browsin tabs auto` goes back to following the first. Without pinning, an unexpected popup
  (OAuth, an ad) changes the context without warning.
- **Shadow DOM: a descendant combinator does not cross the boundary.** Use the selector from inside
  the component (`#shadowbtn`), not `my-widget button`.
- **A cross-origin iframe is invisible**; same-origin works, with correct coordinate offsets.
- **`browsin down` when you are done** — otherwise Chromium stays up until it falls asleep. If another AI works in
  parallel, `down` kills only *your* session; `down --all --fresh` cleans everything. A session idle
  for more than an hour is reaped on its own, and so is the most idle one above 8 live sessions
  (`BROWSIN_MAX_SESSIONS`); its profile, a login included, goes with it. `down` also cancels the active recording; run
  `record stop` before it to keep the GIF/MP4.
- **If the harness dies, the janitor covers it.** Each `launch` creates one detached process per base
  (`BROWSIN_DIR`) that pauses idle pages, repeats the gc on a timer (≤ 10 min) and exits when no session has a live
  browser — the safety net for a browser forgotten when the run or agent that launched it disappears.
  `BROWSIN_JANITOR=off` turns it off; nothing is installed on the machine, and it never touches another
  user's browser nor a session with a command running (the lock is re-checked at the point of killing;
  every `kill` requires the pid to prove in `ps` that it is the browser of that session's profile — a
  reused pid is never killed).
- **One session, one browser.** Inside pi each session and each subagent run gets its own
  (`PI_SESSION_ID`), so parallel agents never fight over the same tab. In Claude Code, each
  conversation (`CLAUDE_CODE_SESSION_ID`). Elsewhere — codex, a shell — the session comes from the
  terminal tab (`TERM_SESSION_ID`). For scripts and parallel work use `browsin lease`; `BROWSIN_SESSION=name`
  is only for a second page that must stay open between commands: reuse the name, and `down` it.
  `browsin status` shows yours and the other live ones; `browsin gc` shows and forces the collection.
- **Commands of the same session are serialised.** A per-session lock keeps two parallel `browsin`
  calls from starting two browsers or reading each other's page — do not count on parallelism
  *within* a session; the second command waits for the first to exit. Different sessions really run
  in parallel.
- **Under a macOS sandbox (Seatbelt) the browser turns off Chromium's own sandbox by itself.** Chromium cannot
  sandbox its children inside another sandbox; a fresh browser that loses its socket on the first
  command (`CDP socket error before Page.enable answered`) is relaunched once with `--no-sandbox`,
  and the session remembers. `BROWSIN_NO_SANDBOX=1` forces it. Do not reinstall the browsers for
  this error, and do not fall back to Playwright.
- **A stuck command ends in `timed out after Nms`, not in a hang.** Every CDP *message* has a
  deadline (`BROWSIN_CDP_TIMEOUT_MS`, default 60000ms, `0` disables), and a socket that dies
  mid-command rejects what was in flight (`CDP socket closed before <method> answered`) — both
  commands and `once` event waits. So a page blocked in a JS loop or a dead browser costs one
  failed command (exit 1) instead of a parked session holding its lock. **Scope of the variable:**
  it only moves that per-message tier. Fixed by cost are `snap`/`pdf` (180s, real rasterisation),
  `/json/*` control (5s; `tabs close` asks 2s), the WebSocket handshake (10s) and flow waits
  (`once`, `--timeout`, mount, `--wait`, requests in flight) — raising the variable will not
  stretch any of those, and it is worth raising only when a single page-side `js` legitimately
  waits longer than a minute. Recovery for a wedged page is still `browsin reload`.
- **A missing binary means `scripts/install-browsers.sh`**, not `npm install`. `browsin doctor` shows
  which one is in use and shouts when it fell back to the system Chrome.
- **Chromium only.** A Safari/WebKit or Firefox bug does not show here.
- **Before changing browsin**, run `test/suite.sh`.
