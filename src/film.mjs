import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve as resolvePath } from 'node:path';
import { connect } from './browser.mjs';
import { ROOT, SHOTS, ensureDirs } from './paths.mjs';
import { encode, findFfmpeg, jpegSize } from './recording.mjs';
import { drawSheet, pickMoments } from './sheet.mjs';

/**
 * `browsin record film`: the page moving, in real time. `record start/stop`
 * keeps one frame per command, which shows a flow but not a movement. This one
 * holds the command for --seconds while the browser streams every frame it
 * draws (Page.startScreencast), so there is no screen-capture permission, no
 * window and no process left behind.
 *
 * Who asks picks what comes back: `--format frames` is one image with the
 * moments and their times, for a model that reads images; `mp4` is for one that
 * reads video (or a person); both with `mp4,frames`.
 */

const FILM_DIR = join(ROOT, 'film');
const EXT = { mp4: 'mp4', gif: 'gif', frames: 'jpg' };
const BY_EXT = { mp4: 'mp4', gif: 'gif', jpg: 'frames', jpeg: 'frames' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const num = (args, key, flag, fallback, min, max) => {
  if (args[key] === undefined) return fallback;
  const n = Number(args[key]);
  if (args[key] === true || !Number.isFinite(n) || n < min || n > max) throw new Error(`${flag} must be a number between ${min} and ${max}`);
  return n;
};

/** Formats and output paths: -o's extension picks the format when --format does not. */
const outputs = (args) => {
  const o = args.o || args.out;
  const ext = o ? extname(o).slice(1).toLowerCase() : '';
  const formats = args.format ? [...new Set(String(args.format).toLowerCase().split(',').map((f) => f.trim()).filter(Boolean))]
    : [BY_EXT[ext] || 'frames'];
  const bad = formats.find((f) => !EXT[f]);
  if (bad || !formats.length) throw new Error(`unknown --format ${bad || args.format} (frames, mp4, gif — or a list: mp4,frames)`);
  if (formats.length === 1 && BY_EXT[ext] && BY_EXT[ext] !== formats[0]) {
    throw new Error(`--format ${formats[0]} conflicts with the extension of ${o} (.${ext})`);
  }
  let base;
  if (o) base = resolvePath(BY_EXT[ext] ? o.slice(0, -ext.length - 1) : o);
  else {
    const name = String(args.name || 'film').replace(/[^\w.-]+/g, '-').replace(/^[-.]+/, '').slice(0, 60) || 'film';
    ensureDirs();
    base = join(SHOTS, name);
    for (let n = 2; formats.some((f) => existsSync(`${base}.${EXT[f]}`)); n++) base = join(SHOTS, `${name}-${n}`);
  }
  mkdirSync(dirname(base), { recursive: true });
  return formats.map((format) => ({ format, out: `${base}.${EXT[format]}` }));
};

export const film = async (args, { findEl }) => {
  const seconds = num(args, 'seconds', '--seconds', 3, 0.1, 120);
  const fps = num(args, 'fps', '--fps', 30, 1, 60);
  const quality = num(args, 'quality', '--quality', 85, 1, 100);
  const count = Math.round(num(args, 'count', '--count', 12, 1, 60));
  const width = num(args, 'width', '--width', 0, 16, 4000);
  const pad = num(args, 'pad', '--pad', 0, 0, 2000);
  if (args.do === true) throw new Error("--do needs the JS that starts the action: --do 'game.attack()'");
  const wanted = outputs(args);
  const ffmpeg = wanted.some((w) => w.format !== 'frames') ? findFfmpeg() : null;
  if (!ffmpeg && wanted.some((w) => w.format !== 'frames')) {
    throw new Error('ffmpeg not found — mp4 and gif need it (macOS: brew install ffmpeg); --format frames does not');
  }

  rmSync(FILM_DIR, { recursive: true, force: true });
  mkdirSync(FILM_DIR, { recursive: true });
  const { cdp, viewport } = await connect();
  try {
    const box = args.clip ? await findEl(cdp, args.clip, { nth: Number(args.nth || 0), scroll: true }) : null;
    if (box && (box.w < 1 || box.h < 1)) throw new Error(`--clip element has no size: ${args.clip}`);

    const frames = [];
    let onFirst;
    const first = new Promise((r) => { onFirst = r; });
    const minGap = (1000 / fps) * 0.75;
    cdp.on((m) => {
      if (m.method !== 'Page.screencastFrame') return;
      cdp.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {});
      const t = (m.params.metadata.timestamp || Date.now() / 1000) * 1000;
      if (frames.length && t - frames.at(-1).t < minGap) return;
      const file = join(FILM_DIR, `f${String(frames.length + 1).padStart(6, '0')}.jpg`);
      writeFileSync(file, Buffer.from(m.params.data, 'base64'));
      frames.push({ file, t });
      onFirst();
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1 });
    await Promise.race([first, sleep(5000)]);
    if (!frames.length) throw new Error('the browser sent no frame in 5s — is the page stuck? (browsin reload)');

    // Time zero is the action, not the wait for the first frame.
    const start = Date.now();
    let doError = null;
    const doing = args.do ? cdp.evalRepl(String(args.do), { timeout: seconds * 1000 + 5000 }).catch((err) => { doError = err.message; }) : null;
    await sleep(seconds * 1000);
    const end = Date.now();
    await cdp.send('Page.stopScreencast');
    if (doing) await Promise.race([doing, sleep(50)]);
    if (doError) throw new Error(`--do failed: ${doError.split('\n')[0]}`);

    // From here the last frame before zero stands for zero.
    const before = frames.filter((f) => f.t <= start).at(-1) || frames[0];
    const used = [{ ...before, t: start }, ...frames.filter((f) => f.t > start && f.t <= end && f !== before)];
    const size = jpegSize(readFileSync(used[0].file)) || { w: viewport.width, h: viewport.height };
    const k = size.w / viewport.width;
    let crop = null;
    if (box) {
      const x = Math.max(0, Math.floor((box.left - pad) * k)), y = Math.max(0, Math.floor((box.top - pad) * k));
      crop = { x, y, w: Math.min(size.w, Math.ceil((box.left + box.w + pad) * k)) - x, h: Math.min(size.h, Math.ceil((box.top + box.h + pad) * k)) - y };
      if (crop.w < 2 || crop.h < 2) throw new Error(`--clip element is outside the viewport: ${args.clip}`);
    }

    const lines = [];
    for (const { format, out } of wanted) {
      if (format === 'frames') {
        const s = await drawSheet(cdp, pickMoments(used, start, end, count), { size, crop, out });
        lines.push(`record  ${out}`, `size  ${s.width}x${s.height} · ${count} moments, ${s.cols} per row, time under each · ${(statSync(out).size / 1024).toFixed(0)} KB`);
      } else {
        const src = crop || { w: size.w, h: size.h };
        const outW = Math.max(2, Math.floor((width || src.w) / 2) * 2);
        const outH = Math.max(2, Math.round((src.h * outW) / src.w / 2) * 2);
        const durs = used.map((f, i) => (i + 1 < used.length ? used[i + 1].t : end) - f.t);
        encode({ ffmpeg, frames: used, durs, format, out, fps, dir: FILM_DIR, constant: true,
          filter: `${crop ? `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},` : ''}scale=${outW}:${outH}:flags=lanczos` });
        lines.push(`record  ${out}`, `size  ${outW}x${outH} · ${seconds}s at ${fps} fps · ${(statSync(out).size / 1024).toFixed(0)} KB`);
      }
    }
    const drawn = (used.length - 1) / ((end - start) / 1000);
    let gap = 0;
    for (let i = 1; i < used.length; i++) gap = Math.max(gap, used[i].t - used[i - 1].t);
    if (used.length < 2) lines.push('note  nothing moved: the page drew no new frame while filming (start the action with --do \'<js>\')');
    else {
      lines.push(`real  ${used.length} frames filmed · ${drawn.toFixed(0)} per second · longest wait between two ${gap.toFixed(0)}ms`);
      if (drawn < Math.min(fps, 24) * 0.75) lines.push('note  few frames: either little moved or the machine is busy — do not judge smoothness from this film (`browsin perf` measures it)');
    }
    if (args['keep-frames']) lines.push(`note  every frame kept in ${FILM_DIR} until the next film`);
    return lines.join('\n');
  } finally {
    await cdp.send('Page.stopScreencast').catch(() => {});
    cdp.close();
    if (!args['keep-frames']) rmSync(FILM_DIR, { recursive: true, force: true });
  }
};
