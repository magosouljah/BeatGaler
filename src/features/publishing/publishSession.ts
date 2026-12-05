// The state of one publication, with no interface: generate the video, connect the channel, publish. Nothing is
// uploaded before publish() is called, and a failed upload keeps the generated video so it is not rendered again.
import type { PublisherSources } from "./publisherSources";
import type { YouTubeChannel, YouTubeSession } from "./youtubeAccess";
import type { YouTubeVideoDetails } from "./youtubeUpload";

type PublishStage = "idle" | "generating" | "ready" | "uploading" | "published";
interface PublishSnapshot {
  readonly stage: PublishStage;
  /** 0–100 while generating. */
  readonly progress: number;
  readonly video: { readonly blob: Blob; readonly generatedInMs: number } | null;
  readonly channel: YouTubeChannel | null;
  readonly connecting: boolean;
  readonly url: string | null;
  readonly error: string | null;
}
export interface PublishSessionPorts {
  loadSources(): Promise<PublisherSources>;
  render(audio: Blob, artwork: Blob, signal: AbortSignal, progress: (percent: number) => void): Promise<Blob>;
  connect(signal: AbortSignal): Promise<YouTubeSession>;
  upload(details: YouTubeVideoDetails, video: Blob, token: string, signal: AbortSignal): Promise<string>;
  revoke(token: string): Promise<void>;
  now?(): number;
}
export type PublishSession = ReturnType<typeof createPublishSession>;

const INITIAL: PublishSnapshot = { stage: "idle", progress: 0, video: null, channel: null, connecting: false, url: null, error: null };
const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

export function createPublishSession(ports: PublishSessionPorts) {
  const now = ports.now ?? Date.now;
  const listeners = new Set<() => void>();
  let snapshot = INITIAL;
  let access: YouTubeSession | null = null;
  let work: AbortController | null = null;
  let link: AbortController | null = null;
  let closed = false;

  const set = (patch: Partial<PublishSnapshot>) => {
    if (closed) return;
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const busy = () => snapshot.stage === "generating" || snapshot.stage === "uploading";

  /** Renders the video from the beat's audio and `artwork` (or the beat's own cover). */
  async function generate(artwork: Blob | null = null): Promise<void> {
    if (closed || busy()) return;
    const controller = work = new AbortController();
    set({ stage: "generating", progress: 0, video: null, url: null, error: null });
    const startedAt = now();
    try {
      const sources = await ports.loadSources();
      controller.signal.throwIfAborted();
      const image = artwork ?? sources.artwork;
      if (!image) throw new Error("Choose an image before generating the video.");
      const blob = await ports.render(sources.audio, image, controller.signal, (percent) => { if (work === controller) set({ progress: percent }); });
      controller.signal.throwIfAborted();
      set({ stage: "ready", progress: 100, video: { blob, generatedInMs: now() - startedAt } });
    } catch (error) {
      set({ stage: "idle", progress: 0, error: controller.signal.aborted ? null : messageOf(error, "Could not generate the video.") });
    } finally {
      if (work === controller) work = null;
    }
  }

  async function connect(): Promise<void> {
    if (closed || snapshot.connecting) return;
    const controller = link = new AbortController();
    set({ connecting: true, error: null });
    try {
      const session = await ports.connect(controller.signal);
      if (controller.signal.aborted) return;
      access = session;
      set({ channel: session.channel, connecting: false });
    } catch (error) {
      set({ connecting: false, error: controller.signal.aborted ? null : messageOf(error, "Could not connect YouTube.") });
    } finally {
      if (link === controller) link = null;
    }
  }

  /** Forgets the channel and asks Google to revoke the permission. */
  async function disconnect(): Promise<void> {
    const token = access?.token;
    access = null;
    set({ channel: null });
    if (token) await ports.revoke(token).catch(() => { /* the user can still revoke it from their Google account */ });
  }

  /** The only place a video leaves the browser. */
  async function publish(details: YouTubeVideoDetails): Promise<void> {
    const video = snapshot.video?.blob;
    if (closed || snapshot.stage !== "ready" || !video) return;
    if (!access) { set({ error: "Connect your YouTube channel first." }); return; }
    if (access.expiresAt <= now()) { access = null; set({ channel: null, error: "Your Google session expired. Connect again." }); return; }
    const controller = work = new AbortController();
    set({ stage: "uploading", error: null });
    try {
      const url = await ports.upload(details, video, access.token, controller.signal);
      set({ stage: "published", url });
    } catch (error) {
      set({ stage: "ready", error: controller.signal.aborted ? null : messageOf(error, "Could not upload the video.") });
    } finally {
      if (work === controller) work = null;
    }
  }

  /** Stops the generation or the upload in progress. */
  function cancel(): void { work?.abort(); }

  /** Ends the session: stops everything and forgets the video and the Google permission held in memory. */
  function close(): void {
    work?.abort(); link?.abort();
    closed = true;
    access = null; snapshot = INITIAL;
    listeners.clear();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    generate, connect, disconnect, publish, cancel, close,
  };
}
