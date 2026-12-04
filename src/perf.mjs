import { writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { isSoftware, pageGL, probeRenderer } from './webgl.mjs';

/**
 * `browsin perf`: what a game developer asks after every change — how smooth,
 * how much garbage, where the time goes — in four lines instead of a
 * hand-written CDP script. Measured from the page's own frame cadence (a rAF
 * loop beside the game's), the sampling heap profiler (counting objects the GC
 * already collected, so it is the allocation *rate*, not what is live), and the
 * Performance domain's cumulative durations. `--trace` adds a timeline trace
 * (saved to a file DevTools opens) and summarises long tasks, GC pauses and the
 * top self-time functions from it.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (b) => (b / 1048576).toFixed(1);
const pct = (xs, p) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const f1 = (n) => n.toFixed(1);
const where = (cf) => {
  const file = cf.url ? basename(cf.url.split('?')[0]) : '';
  return `${cf.functionName || '(anon)'}${file ? ` ${file}:${cf.lineNumber + 1}` : ''}`;
};

const RAF_START = `(() => {
  const p = window.__bperf = { ts: [], on: true };
  const f = (t) => { if (!p.on) return; p.ts.push(t); requestAnimationFrame(f); };
  requestAnimationFrame(f);
  return performance.now();
})()`;
const RAF_STOP = `(() => {
  const p = window.__bperf; if (!p) return 'null';
  p.on = false; return JSON.stringify(p.ts);
})()`;

const TRACE_CATEGORIES = ['devtools.timeline', 'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame', 'toplevel', 'v8', 'v8.execute', 'blink.user_timing',
  'disabled-by-default-v8.cpu_profiler'];

const metricsMap = async (cdp) => {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(metrics.map((m) => [m.name, m.value]));
};

/** Self time per function from the sampling heap profile tree: bytes allocated. */
const allocTop = (profile) => {
  const by = new Map();
  let total = 0;
  const walk = (n) => {
    if (n.selfSize) {
      total += n.selfSize;
      const k = where(n.callFrame);
      by.set(k, (by.get(k) || 0) + n.selfSize);
    }
    for (const c of n.children || []) walk(c);
  };
  walk(profile.head);
  return { total, top: [...by].sort((a, b) => b[1] - a[1]).slice(0, 3) };
};

const readStream = async (cdp, handle) => {
  const parts = [];
  for (;;) {
    const r = await cdp.send('IO.read', { handle, size: 1 << 20 });
    parts.push(r.base64Encoded ? Buffer.from(r.data, 'base64').toString('utf8') : r.data);
    if (r.eof) break;
  }
  await cdp.send('IO.close', { handle }).catch(() => {});
  return parts.join('');
};

/** Long tasks, GC pauses and top self-time functions of the page's renderer. */
export const summarizeTrace = (events, t0us) => {
  const mains = events.filter((e) => e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain');
  // The page's renderer is the CrRendererMain that did the most work.
  let best = null, bestDur = -1;
  for (const m of mains) {
    const d = events.reduce((a, e) => a + (e.pid === m.pid && e.tid === m.tid && e.name === 'RunTask' ? e.dur || 0 : 0), 0);
    if (d > bestDur) { best = m; bestDur = d; }
  }
  if (!best) return null;
  const on = (e) => e.pid === best.pid && e.tid === best.tid && e.ph === 'X';
  const rel = (e) => (e.ts - t0us) / 1e6;
  const long = events.filter((e) => on(e) && e.name === 'RunTask' && e.dur > 50000);
  const gcs = events.filter((e) => on(e) && (e.name === 'MinorGC' || e.name === 'MajorGC'));
  const maxLong = long.reduce((a, e) => (e.dur > (a?.dur || 0) ? e : a), null);
  const gcTotal = gcs.reduce((a, e) => a + e.dur, 0);
  const gcMax = gcs.reduce((a, e) => (e.dur > (a?.dur || 0) ? e : a), null);

  // CPU samples: ProfileChunk events carry incremental node lists + samples.
  const nodes = new Map();
  const self = new Map();
  for (const e of events) {
    if (e.name !== 'ProfileChunk' || e.pid !== best.pid) continue;
    const cp = e.args?.data?.cpuProfile || {};
    for (const n of cp.nodes || []) nodes.set(`${e.id}:${n.id}`, n.callFrame);
    const deltas = e.args?.data?.timeDeltas || [];
    (cp.samples || []).forEach((id, i) => {
      const key = `${e.id}:${id}`;
      self.set(key, (self.get(key) || 0) + (deltas[i + 1] ?? deltas[i] ?? 0));
    });
  }
  const fnSelf = new Map();
  for (const [key, us] of self) {
    const cf = nodes.get(key);
    if (!cf || /^\((idle|program|root)\)$/.test(cf.functionName)) continue;
    const k = where(cf);
    fnSelf.set(k, (fnSelf.get(k) || 0) + us);
  }
  return {
    longTasks: long.length, longMaxMs: maxLong ? maxLong.dur / 1000 : 0, longMaxAt: maxLong ? rel(maxLong) : null,
    gcCount: gcs.length, gcTotalMs: gcTotal / 1000, gcMaxMs: gcMax ? gcMax.dur / 1000 : 0, gcMaxKind: gcMax?.name || null,
    cpuTop: [...fnSelf].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, us]) => [k, us / 1000]),
  };
};

const shortRenderer = (r) => {
  if (!r) return 'none';
  if (isSoftware(r)) return 'SwiftShader (software!)';
  return r.replace(/^ANGLE \((.*)\)$/, '$1').replace(/^[^,]+, /, '').replace(/,? ?Unspecified Version/, '').replace(/ANGLE Metal Renderer: /, 'Metal ').slice(0, 48);
};

/**
 * Measures for `seconds` on the attached page and returns the report lines.
 * `traceFile`: when set, also traces and writes the trace there.
 */
export const measurePerf = async (cdp, { seconds = 5, traceFile = null } = {}) => {
  const gl = await pageGL(cdp);
  const renderer = gl?.renderer || (await probeRenderer(cdp));

  await cdp.send('Performance.enable', { timeDomain: 'timeTicks' }).catch(() => {});
  await cdp.send('HeapProfiler.enable');
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  const heap0 = await cdp.send('Runtime.getHeapUsage');
  const m0 = await metricsMap(cdp).catch(() => null);
  await cdp.send('HeapProfiler.startSampling', {
    samplingInterval: 16384, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
  });

  let traceDone = null;
  if (traceFile) {
    traceDone = cdp.once('Tracing.tracingComplete', { timeout: (seconds + 60) * 1000 });
    await cdp.send('Tracing.start', { transferMode: 'ReturnAsStream', traceConfig: { includedCategories: TRACE_CATEGORIES } });
  }

  const t0 = Date.now();
  await cdp.eval(RAF_START);
  // Heap drops between polls are GCs (≈: two in one interval count once).
  let prev = heap0.usedSize, gcApprox = 0, peak = heap0.usedSize;
  while (Date.now() - t0 < seconds * 1000) {
    await sleep(200);
    const h = await cdp.send('Runtime.getHeapUsage').catch(() => null);
    if (!h) continue;
    if (h.usedSize < prev - 65536) gcApprox++;
    prev = h.usedSize; peak = Math.max(peak, h.usedSize);
  }
  const ts = JSON.parse(await cdp.eval(RAF_STOP).catch(() => 'null'));
  const wall = (Date.now() - t0) / 1000;
  const { profile } = await cdp.send('HeapProfiler.stopSampling');
  const heap1 = await cdp.send('Runtime.getHeapUsage');
  const m1 = await metricsMap(cdp).catch(() => null);

  let trace = null;
  if (traceFile) {
    await cdp.send('Tracing.end');
    const { stream } = await traceDone;
    const text = await readStream(cdp, stream);
    mkdirSync(dirname(traceFile), { recursive: true });
    writeFileSync(traceFile, text);
    const parsed = JSON.parse(text);
    const events = Array.isArray(parsed) ? parsed : parsed.traceEvents || [];
    const start = events.find((e) => e.name === 'TracingStartedInBrowser')?.ts ?? Math.min(...events.filter((e) => e.ts).map((e) => e.ts));
    trace = summarizeTrace(events, start);
  }

  const out = [];
  if (!ts || ts.length < 2) {
    out.push(`perf  ${f1(wall)}s · no frames (page navigated away, or rAF never ran) · gl ${shortRenderer(renderer)}`);
  } else {
    const d = ts.slice(1).map((t, i) => t - ts[i]);
    const span = (ts.at(-1) - ts[0]) / 1000;
    const jank = (ms) => d.map((x, i) => [x, (ts[i + 1] - ts[0]) / 1000]).filter(([x]) => x > ms);
    const j25 = jank(25), j50 = jank(50);
    const at = (list) => (list.length ? ` (${list.slice(0, 6).map(([, s]) => `${f1(s)}s`).join(' ')}${list.length > 6 ? ' …' : ''})` : '');
    out.push(`perf  ${f1(wall)}s · ${d.length} frames · ${f1(d.length / span)} fps · gl ${shortRenderer(renderer)}`);
    out.push(`frame p50 ${f1(pct(d, 50))} · p95 ${f1(pct(d, 95))} · p99 ${f1(pct(d, 99))} · max ${f1(Math.max(...d))} ms · >25ms ${j25.length}${at(j25)} · >50ms ${j50.length}${at(j50)}`);
  }
  const alloc = allocTop(profile);
  const top = alloc.top.map(([k, b]) => `${k} ${Math.round((100 * b) / (alloc.total || 1))}%`).join(', ');
  out.push(`heap  ${mb(heap0.usedSize)}→${mb(heap1.usedSize)} MB (peak ${mb(peak)}) · alloc ${mb(alloc.total / wall)} MB/s · gc≈${gcApprox}${top ? ` · top ${top}` : ''}`);
  if (m0 && m1) {
    const share = (k) => `${Math.round((100 * ((m1[k] || 0) - (m0[k] || 0))) / wall)}%`;
    out.push(`main  busy ${share('TaskDuration')} · script ${share('ScriptDuration')} · layout ${share('LayoutDuration')} · style ${share('RecalcStyleDuration')}`);
  }
  if (traceFile) {
    out.push(`trace ${traceFile}  (DevTools › Performance › load)`);
    if (trace) {
      out.push(`long  ${trace.longTasks} task(s) >50ms${trace.longTasks ? ` · max ${Math.round(trace.longMaxMs)}ms @${f1(trace.longMaxAt)}s` : ''}`);
      out.push(`gc    ${trace.gcCount} pause(s) · ${f1(trace.gcTotalMs)}ms total${trace.gcCount ? ` · max ${f1(trace.gcMaxMs)}ms (${trace.gcMaxKind})` : ''}`);
      if (trace.cpuTop.length) out.push(`cpu   ${trace.cpuTop.map(([k, ms]) => `${k} ${Math.round(ms)}ms`).join(' · ')}`);
    } else out.push('note  trace had no renderer main thread to summarise');
  }
  return out;
};
