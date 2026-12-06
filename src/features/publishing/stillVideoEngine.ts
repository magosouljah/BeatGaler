// Generates a beat's video without blocking the page: the work happens in stillVideoWorker, this module starts it,
// reports its progress and stops it when the user cancels.
import type { StillVideoMessage, StillVideoRequest } from "./stillVideoWorker";

/** The beat's `audio` over its `artwork` as a 1080p MP4. `progress` receives 0–99 while it is being generated. */
export function renderStillBeatVideo(audio: Blob, artwork: Blob, signal: AbortSignal, progress: (percent: number) => void): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("Video generation cancelled.")); return; }
    const worker = new Worker(new URL("./stillVideoWorker.ts", import.meta.url), { type: "module" });
    const finish = (settle: () => void) => { signal.removeEventListener("abort", cancel); worker.terminate(); settle(); };
    const cancel = () => finish(() => reject(new Error("Video generation cancelled.")));
    signal.addEventListener("abort", cancel, { once: true });
    worker.onmessage = ({ data }: MessageEvent<StillVideoMessage>) => {
      if (data.type === "progress") progress(data.percent);
      else if (data.type === "done") finish(() => resolve(new Blob([data.video], { type: "video/mp4" })));
      else finish(() => reject(new Error(data.message)));
    };
    worker.onerror = () => finish(() => reject(new Error("Could not generate the video.")));
    worker.postMessage({ audio, artwork } satisfies StillVideoRequest);
  });
}
