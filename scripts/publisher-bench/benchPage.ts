// The measuring page. bench.mjs opens it in a real browser and asks it to run one case at a time on the Publisher's
// video engine.
import { renderStillBeatVideo } from "../../src/features/publishing/stillVideoEngine";

interface BenchCase {
  /** "reposo" generates nothing for a few seconds: the reference for how the page feels when idle. */
  engine: "motor" | "reposo";
  audioUrl: string;
  imageUrl: string;
  /** Name under which the resulting video is handed back to bench.mjs to be inspected. */
  save?: string;
}

const heapMb = () => ((performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 1_048_576;

async function run(spec: BenchCase) {
  const [audio, image] = await Promise.all([spec.audioUrl, spec.imageUrl].map(async (url) => (await fetch(url)).blob()));
  // How the page itself feels while generating: the longest pause between two screen frames.
  let watching = true, last = performance.now(), longestPauseMs = 0;
  const watch = (now: number) => {
    longestPauseMs = Math.max(longestPauseMs, now - last); last = now;
    if (watching) requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
  const heapBefore = heapMb();
  let heapPeak = heapBefore, samples = 0, hiddenSamples = 0;
  const sampler = window.setInterval(() => { heapPeak = Math.max(heapPeak, heapMb()); samples++; if (document.hidden) hiddenSamples++; }, 200);
  const startedAt = performance.now();
  try {
    const video = spec.engine === "reposo"
      ? await new Promise<Blob>((resolve) => { window.setTimeout(() => resolve(new Blob()), 5000); })
      : await renderStillBeatVideo(audio, image, new AbortController().signal, () => {});
    const totalMs = Math.round(performance.now() - startedAt);
    watching = false;
    if (spec.save && video.size) await fetch(`/bench-output/${spec.save}`, { method: "POST", body: video });
    return {
      totalMs, bytes: video.size, longestPauseMs: Math.round(longestPauseMs), heapGrowthPeakMb: Math.round(heapPeak - heapBefore),
      // Share of the run during which this tab was not the one on screen.
      hiddenShare: samples ? Math.round(hiddenSamples / samples * 100) : 0,
    };
  } finally {
    watching = false;
    window.clearInterval(sampler);
  }
}

const bench = {
  state: "idle" as "idle" | "running" | "done",
  result: null as unknown,
  start(spec: BenchCase) {
    bench.state = "running"; bench.result = null;
    run(spec).then((result) => { bench.result = result; }, (error) => { bench.result = { error: String(error?.message ?? error) }; }).finally(() => { bench.state = "done"; });
  },
};
(window as Window & { bench?: typeof bench }).bench = bench;
