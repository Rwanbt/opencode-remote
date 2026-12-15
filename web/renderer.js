// Picks Rune's canvas renderer for this phone, before boot.js starts the app.
//
// WebGPU is the faster renderer on recent GPUs (Adreno 750: steady at the panel's rate, where the
// CPU canvas drops frames), but Adreno 6xx phones take 44-88 ms to present each full-resolution
// WebGPU frame in WebView (Mi 10 Pro: ~20 fps, against ~60 fps on the CPU canvas). The GPU family
// gives the first choice; slow scrolling measured on WebGPU switches the next start to the CPU.
const KEY = "rune.remote.renderer";

export function initialRenderer(saved, info, build) {
  if (saved?.build === build && (saved.mode === "only" || saved.mode === "auto")) return saved.mode;
  if (!info) return "only";
  const old = info.vendor === "qualcomm" && /^adreno-[2-6]xx$/.test(info.architecture);
  return old ? "only" : "auto";
}

// Median frame interval over enough scrolling frames, or null while there are too few.
export function scrollsSlowly(intervals) {
  if (intervals.length < 180) return null;
  const sorted = [...intervals].sort((a, b) => a - b);
  return sorted[sorted.length >> 1] > 28;
}

function read() {
  try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; }
}

function write(mode, build) {
  try { localStorage.setItem(KEY, JSON.stringify({mode, build})); } catch {}
}

function watchScrolling(build) {
  const intervals = [];
  let until = 0, last = 0, running = false;
  const frame = () => {
    const now = performance.now();
    if (last && now - last < 250) intervals.push(now - last);
    last = now;
    const slow = scrollsSlowly(intervals);
    if (slow !== null) {
      removeEventListener("touchmove", moved, true);
      if (slow) write("only", build);
      return;
    }
    if (now < until) requestAnimationFrame(frame);
    else { running = false; last = 0; }
  };
  const moved = () => {
    until = performance.now() + 60;
    if (!running) { running = true; requestAnimationFrame(frame); }
  };
  // Startup frames (pipelines compiling, history loading) say nothing about steady scrolling.
  setTimeout(() => addEventListener("touchmove", moved, {capture: true, passive: true}), 15000);
}

export async function chooseRenderer() {
  if (globalThis.RUNE_CPU_FIRST !== undefined) return;
  // A WebView update may fix or break a driver path: measure again for each version.
  const build = navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] ?? "";
  const saved = read();
  let mode = initialRenderer(saved, undefined, build);
  if (saved?.build !== build) {
    const adapter = await Promise.race([
      Promise.resolve(navigator.gpu?.requestAdapter()).catch(() => null),
      new Promise(resolve => setTimeout(resolve, 1500, null)),
    ]);
    mode = initialRenderer(null, adapter?.info, build);
    write(mode, build);
  }
  globalThis.RUNE_CPU_FIRST = mode;
  if (mode === "auto") watchScrolling(build);
}