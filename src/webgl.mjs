/**
 * Runs inside the page before any page script (like the collector): notes every
 * WebGL context the page creates and the renderer it landed on, in
 * `window.__browsinGL`. That is how `check`, `snapshot` and `perf` can say "this
 * game is rendering on SwiftShader" — a week of perf numbers and screenshots
 * were wrong because nobody saw it. Reading the renderer never creates a
 * context of its own: only contexts the page asked for are inspected.
 * Idempotent: injected on every navigation and on every attach.
 */
export const GLHOOK = `(() => {
  if (window.__browsinGL) return;
  const info = window.__browsinGL = { contexts: 0, renderer: null, version: null };
  const note = (ctx, type) => {
    if (!ctx || ctx.__browsinSeen) return;
    try { Object.defineProperty(ctx, '__browsinSeen', { value: true }); } catch {}
    info.contexts++;
    if (info.renderer) return;
    try {
      const ext = ctx.getExtension('WEBGL_debug_renderer_info');
      info.renderer = String(ext ? ctx.getParameter(ext.UNMASKED_RENDERER_WEBGL) : ctx.getParameter(ctx.RENDERER));
      info.version = type;
    } catch {}
  };
  const wrap = (proto) => {
    if (!proto || !proto.getContext) return;
    const orig = proto.getContext;
    proto.getContext = function (type, ...rest) {
      const ctx = orig.call(this, type, ...rest);
      if (/^(webgl2?|experimental-webgl)$/.test(type)) note(ctx, type);
      return ctx;
    };
  };
  wrap(window.HTMLCanvasElement && HTMLCanvasElement.prototype);
  wrap(window.OffscreenCanvas && OffscreenCanvas.prototype);
})()`;

/** What the page's own WebGL contexts run on: `{ contexts, renderer, version }`, or null. */
export const pageGL = async (cdp) => {
  const raw = await cdp.eval('window.__browsinGL ? JSON.stringify(window.__browsinGL) : "null"').catch(() => 'null');
  const gl = JSON.parse(raw);
  return gl && gl.contexts ? gl : null;
};

/**
 * The renderer this browser gives WebGL, from a throwaway canvas whose context
 * is released right after — for `perf` on a page that has no context yet.
 */
export const probeRenderer = async (cdp) => cdp.eval(`(() => {
  const c = document.createElement('canvas');
  const g = c.getContext('webgl2') || c.getContext('webgl');
  if (!g) return null;
  const e = g.getExtension('WEBGL_debug_renderer_info');
  const r = String(e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER));
  g.getExtension('WEBGL_lose_context')?.loseContext();
  return r;
})()`).catch(() => null);

export const isSoftware = (renderer) => /swiftshader|llvmpipe|software/i.test(renderer || '');

/** One `warn` line when the page uses WebGL on a software rasteriser (or got none). */
export const glWarning = (gl) => {
  if (!gl) return null;
  if (!gl.renderer) return 'warn  WebGL context failed (GPU init?) — browsin down, retry';
  if (isSoftware(gl.renderer)) return 'warn  WebGL on SwiftShader (software): perf/looks wrong — rerun with --gpu';
  return null;
};
