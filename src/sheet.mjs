import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CDP, HEAVY_TIMEOUT_MS } from './cdp.mjs';
import { readState } from './paths.mjs';

/**
 * A contact sheet: many moments of a recording in one image, each with its time
 * under it. It is how a model that reads images but not video watches a
 * movement. Drawn by the browser itself (a spare window, closed at the end),
 * because a stock ffmpeg often has no text filter.
 */

const LONG_SIDE = 1560; // what vision models keep without shrinking it
const LABEL = 22;
const GAP = 4;

/** The fewest columns (largest cells) whose sheet still fits LONG_SIDE both ways. */
const grid = (n, w, h) => {
  for (let cols = 1; ; cols++) {
    const cw = Math.min(w, Math.floor((LONG_SIDE - GAP * (cols + 1)) / cols));
    const ch = Math.round((cw * h) / w);
    const rows = Math.ceil(n / cols);
    if (cols >= n || rows * (ch + LABEL + GAP) + GAP <= LONG_SIDE) {
      return { cols, rows, cw, ch, W: cols * (cw + GAP) + GAP, H: rows * (ch + LABEL + GAP) + GAP };
    }
  }
};

/** `count` moments evenly spread over the recording: the frame on screen at each one. */
export const pickMoments = (frames, start, end, count) => {
  const n = Math.max(1, count);
  return Array.from({ length: n }, (_, i) => {
    const t = n === 1 ? start : start + ((end - start) * i) / (n - 1);
    let hit = frames[0];
    for (const f of frames) { if (f.t <= t + 1) hit = f; else break; }
    return { file: hit.file, label: `${((t - start) / 1000).toFixed(2)}s` };
  });
};

/**
 * `cells` is [{file, label}]; `size` the pixels of a frame file; `crop`
 * {x, y, w, h}, in the same pixels, shows only that part of each.
 */
export const drawSheet = async (cdp, cells, { size, crop = null, out }) => {
  const c = crop || { x: 0, y: 0, w: size.w, h: size.h };
  const g = grid(cells.length, c.w, c.h);
  const k = g.cw / c.w;
  const page = join(dirname(cells[0].file), 'sheet.html');
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;background:#222;width:${g.W}px;height:${g.H}px;position:relative;font:600 15px/${LABEL}px ui-monospace,Menlo,monospace;color:#fff}
    div{position:absolute;width:${g.cw}px;text-align:center}
    p{margin:0;width:${g.cw}px;height:${g.ch}px;overflow:hidden;position:relative}
    img{position:absolute;width:${size.w * k}px;height:${size.h * k}px;left:${-c.x * k}px;top:${-c.y * k}px}
  </style>${cells.map((cell, i) => `<div style="left:${GAP + (i % g.cols) * (g.cw + GAP)}px;top:${GAP + Math.floor(i / g.cols) * (g.ch + LABEL + GAP)}px"><p><img src="${pathToFileURL(cell.file)}"></p>${cell.label}</div>`).join('')}`);

  // Its own window: a tab in the page's window would hide the page, and a hidden page stops drawing.
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
  try {
    const tab = await CDP.attach(`ws://127.0.0.1:${readState().port}/devtools/page/${targetId}`);
    try {
      await tab.send('Page.enable');
      const loaded = tab.once('Page.loadEventFired');
      loaded.catch(() => {});
      const nav = await tab.send('Page.navigate', { url: String(pathToFileURL(page)) });
      if (nav.errorText) throw new Error(`could not draw the sheet: ${nav.errorText}`);
      await loaded;
      await tab.eval('Promise.all([...document.images].map((i) => i.decode())).then(() => 1)');
      const shot = await tab.send('Page.captureScreenshot', { format: 'jpeg', quality: 88, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: g.W, height: g.H, scale: 1 } }, { timeout: HEAVY_TIMEOUT_MS });
      writeFileSync(out, Buffer.from(shot.data, 'base64'));
    } finally { tab.close(); }
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    rmSync(page, { force: true });
  }
  return { width: g.W, height: g.H, cols: g.cols, rows: g.rows };
};
