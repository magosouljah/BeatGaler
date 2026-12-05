// The current video engine: it records a canvas and the beat's audio in real time (a 3-minute beat takes 3 minutes,
// on the main thread, with the tab visible). It is the baseline of benchmark P-2; P-3 replaces it.
const WIDTH = 1280;
const HEIGHT = 720;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MAX_DURATION_SECONDS = 600;
const FORMATS = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus"];

/** Records `audio` over the still image `artwork`. `progress` receives 0–89 while recording. */
export async function renderRealtimeBeatVideo(audio: Blob, artwork: Blob, signal: AbortSignal, progress: (percent: number) => void): Promise<Blob> {
  signal.throwIfAborted();
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) throw new Error("Use Chrome or Edge to generate videos.");
  if (audio.size > MAX_AUDIO_BYTES) throw new Error("Development preview supports audio files up to 64 MB.");
  const context = new AudioContext();
  const artworkUrl = URL.createObjectURL(artwork);
  try {
    return await record(audio, artworkUrl, context, signal, progress);
  } finally {
    URL.revokeObjectURL(artworkUrl);
    void context.close();
  }
}

async function record(audio: Blob, artworkUrl: string, context: AudioContext, signal: AbortSignal, progress: (percent: number) => void): Promise<Blob> {
  const decoded = await context.decodeAudioData(await audio.arrayBuffer());
  if (!decoded.duration || decoded.duration > MAX_DURATION_SECONDS) throw new Error("Development preview supports beats up to 10 minutes.");
  // A context created before any click starts suspended and its clock would never advance.
  if (context.state === "suspended") await context.resume();
  const image = new Image();
  image.src = artworkUrl;
  await image.decode().catch(() => { throw new Error("The image could not be read. Choose another one."); });
  signal.throwIfAborted();
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH; canvas.height = HEIGHT;
  const graphics = canvas.getContext("2d");
  if (!graphics) throw new Error("Canvas rendering is unavailable.");
  const paint = () => {
    graphics.fillStyle = "#000"; graphics.fillRect(0, 0, WIDTH, HEIGHT);
    const scale = Math.min(WIDTH / image.naturalWidth, HEIGHT / image.naturalHeight);
    const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
    graphics.drawImage(image, (WIDTH - w) / 2, (HEIGHT - h) / 2, w, h);
  };
  paint();
  const format = FORMATS.find((type) => MediaRecorder.isTypeSupported(type));
  if (!format) throw new Error("WebM recording is unavailable in this browser.");
  const video = canvas.captureStream(25);
  const destination = context.createMediaStreamDestination();
  const source = context.createBufferSource();
  source.buffer = decoded; source.connect(destination);
  const stream = new MediaStream([...video.getVideoTracks(), ...destination.stream.getAudioTracks()]);
  try {
    const recorder = new MediaRecorder(stream, { mimeType: format, videoBitsPerSecond: 1_500_000, audioBitsPerSecond: 192_000 });
    const parts: Blob[] = [];
    return await new Promise<Blob>((resolve, reject) => {
      let failed = false;
      let timer: number | undefined;
      let watchdog: number | undefined;
      const clean = () => { window.clearInterval(timer); window.clearTimeout(watchdog); signal.removeEventListener("abort", abort); };
      const fail = (error: Error) => {
        if (failed) return; failed = true; clean();
        try { source.stop(); } catch { /* it never started */ }
        if (recorder.state !== "inactive") recorder.stop();
        reject(error);
      };
      const abort = () => fail(new Error("Video generation cancelled."));
      recorder.ondataavailable = (event) => { if (event.data.size) parts.push(event.data); };
      recorder.onerror = () => fail(new Error("Video recording failed."));
      recorder.onstop = () => {
        clean();
        if (failed) return;
        const blob = new Blob(parts, { type: "video/webm" });
        if (blob.size) resolve(blob); else reject(new Error("Generated video is empty."));
      };
      source.onended = () => { if (recorder.state === "recording") recorder.stop(); };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      try {
        recorder.start(1000);
        const start = context.currentTime;
        source.start(start);
        timer = window.setInterval(() => { paint(); progress(Math.min(89, Math.round((context.currentTime - start) / decoded.duration * 90))); }, 100);
        watchdog = window.setTimeout(() => fail(new Error("Video generation timed out. Keep this tab visible.")), (decoded.duration + 30) * 1000);
      } catch { fail(new Error("Could not start video generation.")); }
    });
  } finally {
    stream.getTracks().forEach((track) => track.stop());
    source.disconnect();
  }
}
