// P-2: candidate engine, a prototype to be measured. A still image at 1920×1080 encoded as H.264 with very few frames,
// plus the beat's audio, packed as MP4. It does not wait for the audio to play: it runs as fast as the encoder allows.
// If the benchmark picks it, P-3 turns it into the product engine in src/features/publishing and deletes this file.
import { ALL_FORMATS, AudioBufferSource, BlobSource, BufferTarget, CanvasSource, EncodedAudioPacketSource, EncodedPacketSink, Input, Mp4OutputFormat, Output } from "mediabunny";

export interface CandidateOptions {
  /** Video frames per second. A still image needs very few. */
  readonly fps: number;
  /** "copy" puts the original audio in the video untouched (MP3 only); "aac" decodes it and encodes it again. */
  readonly audio: "copy" | "aac";
  readonly hardwareAcceleration: "no-preference" | "prefer-software" | "prefer-hardware";
}
export interface CandidateResult {
  readonly video: Blob;
  readonly seconds: number;
  readonly frames: number;
  /** Milliseconds per stage. "video" and "audio" run at the same time. */
  readonly stages: Record<string, number>;
}

const WIDTH = 1920;
const HEIGHT = 1080;

export async function renderStillBeatVideo(audio: Blob, artwork: Blob, options: CandidateOptions): Promise<CandidateResult> {
  const stages: Record<string, number> = {};
  const timed = async <T>(stage: string, work: () => Promise<T>): Promise<T> => {
    const startedAt = performance.now();
    try { return await work(); } finally { stages[stage] = Math.round(performance.now() - startedAt); }
  };

  const canvas = await timed("image", async () => {
    const bitmap = await createImageBitmap(artwork);
    const surface = new OffscreenCanvas(WIDTH, HEIGHT);
    const graphics = surface.getContext("2d");
    if (!graphics) throw new Error("Canvas rendering is unavailable.");
    graphics.fillStyle = "#000"; graphics.fillRect(0, 0, WIDTH, HEIGHT);
    const scale = Math.min(WIDTH / bitmap.width, HEIGHT / bitmap.height);
    const w = bitmap.width * scale, h = bitmap.height * scale;
    graphics.drawImage(bitmap, (WIDTH - w) / 2, (HEIGHT - h) / 2, w, h);
    bitmap.close();
    return surface;
  });

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  const picture = new CanvasSource(canvas, { codec: "avc", bitrate: 1_000_000, keyFrameInterval: 10, hardwareAcceleration: options.hardwareAcceleration });
  output.addVideoTrack(picture, { frameRate: options.fps });

  let seconds: number;
  let feedAudio: () => Promise<void>;
  if (options.audio === "copy") {
    const track = await timed("audioRead", async () => {
      const found = await new Input({ source: new BlobSource(audio), formats: ALL_FORMATS }).getPrimaryAudioTrack();
      if (!found?.codec) throw new Error("The audio file could not be read.");
      return found;
    });
    seconds = await track.computeDuration();
    const sound = new EncodedAudioPacketSource(track.codec!);
    output.addAudioTrack(sound);
    feedAudio = async () => {
      const decoderConfig = await track.getDecoderConfig();
      let meta = decoderConfig ? { decoderConfig } : undefined;
      for await (const packet of new EncodedPacketSink(track).packets()) { await sound.add(packet, meta); meta = undefined; }
      sound.close();
    };
  } else {
    const decoded = await timed("audioDecode", async () => new OfflineAudioContext(2, 1, 44_100).decodeAudioData(await audio.arrayBuffer()));
    seconds = decoded.duration;
    const sound = new AudioBufferSource({ codec: "aac", bitrate: 192_000 });
    output.addAudioTrack(sound);
    feedAudio = async () => { await sound.add(decoded); sound.close(); };
  }

  await output.start();
  const frames = Math.ceil(seconds * options.fps);
  const feedVideo = async () => {
    for (let frame = 0; frame < frames; frame++) {
      const at = frame / options.fps;
      await picture.add(at, Math.min(1 / options.fps, seconds - at));
    }
    picture.close();
  };
  await Promise.all([timed("video", feedVideo), timed("audio", feedAudio)]);
  await timed("pack", () => output.finalize());
  const buffer = output.target.buffer;
  if (!buffer?.byteLength) throw new Error("Generated video is empty.");
  return { video: new Blob([buffer], { type: "video/mp4" }), seconds, frames, stages };
}
