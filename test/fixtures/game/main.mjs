// A stand-in web game for the suite: an ES module importing another, a WebGL
// canvas cleared to a colour every frame, garbage on purpose, and (with ?jank)
// a 70 ms stall every 40 frames so `perf` has something to find.
import { COLOR } from './lib.mjs';
const gl = document.getElementById('c').getContext('webgl', { preserveDrawingBuffer: true });
const jank = location.search.includes('jank');
let n = 0;
window.garbage = [];
const frame = () => {
  n++;
  window.garbage = Array.from({ length: 2000 }, (_, i) => ({ i, v: Math.random() }));
  if (jank && n % 40 === 0) { const t = performance.now(); while (performance.now() - t < 70); }
  gl.clearColor(...COLOR, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  requestAnimationFrame(frame);
};
document.title = `jogo ${COLOR.join(',')}`;
requestAnimationFrame(frame);
