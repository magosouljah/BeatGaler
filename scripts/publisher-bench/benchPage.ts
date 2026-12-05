// P-2: the measuring page. bench.mjs opens it in a real browser and asks it to run one case at a time.
import { renderRealtimeBeatVideo } from "../../src/features/publishing/realtimeVideoEngine";
import { renderStillBeatVideo, type CandidateOptions } from "./candidateEngine";

interface BenchCase {
  /** "reposo" generates nothing for a few seconds: the reference for how the page feels when idle. */
  engine: "actual" | "candidato" | "reposo";
  audioUrl: string;
  imageUrl: string;
  /** Candidate only. Without them: 1 frame per second, MP3 copied untouched (any other audio encoded as AAC). */
  fps?: number;
  audio?: CandidateOptions["audio"];
  hardwareAcceleration?: CandidateOptions["hardwareAcceleration"];
  /** Name under which the resulting video is handed back to bench.mjs to be inspected. */
  save?: string;
}

const heapMb = () => ((performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 1_048_576;

async function run(spec: BenchCase) {
  const [audio, image] = await Promise.all([spec.audioUrl, spec.imageUrl].map(async (url) => (await fetch(url)).blob()));
  // How the page itself feels while generating: the longest pause between two screen frames.
  let watching = true, last = performance.now(), longestPauseMs = 0, pausesOver50Ms = 0;
  const watch = (now: number) => {
    const gap = now - last; last = now;
    if (gap > longestPauseMs) longestPauseMs = gap;
    if (gap > 50) pausesOver50Ms++;
    if (watching) requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
  const heapBefore = heapMb();
  let heapPeak = heapBefore;
  const sampler = window.setInterval(() => { heapPeak = Math.max(heapPeak, heapMb()); }, 200);
  const startedAt = performance.now();
  try {
    const outcome = spec.engine === "reposo"
      ? await new Promise<{ video: Blob; stages: Record<string, number> }>((resolve) => { window.setTimeout(() => resolve({ video: new Blob(), stages: {} }), 5000); })
      : spec.engine === "actual"
      ? { video: await renderRealtimeBeatVideo(audio, image, new AbortController().signal, () => {}), stages: {} as Record<string, number> }
      : await renderStillBeatVideo(audio, image, { fps: spec.fps ?? 1, audio: spec.audio ?? (spec.audioUrl.endsWith(".mp3") ? "copy" : "aac"), hardwareAcceleration: spec.hardwareAcceleration ?? "no-preference" });
    const totalMs = Math.round(performance.now() - startedAt);
    if (spec.save && outcome.video.size) await fetch(`/bench-output/${spec.save}`, { method: "POST", body: outcome.video });
    return {
      totalMs, stages: outcome.stages, bytes: outcome.video.size, type: outcome.video.type,
      longestPauseMs: Math.round(longestPauseMs), pausesOver50Ms,
      heapGrowthPeakMb: Math.round(heapPeak - heapBefore), heapAfterMb: Math.round(heapMb()),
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
