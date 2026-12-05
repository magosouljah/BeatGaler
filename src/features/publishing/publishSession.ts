// The state of one publication, with no interface: generate the video, connect the channel, publish. Nothing is
// uploaded before publish() is called. A failed or cancelled upload keeps the generated video and the upload itself, so
// publishing again continues where it stopped.
import type { PublisherSources } from "./publisherSources";
import type { YouTubeChannel, YouTubeSession } from "./youtubeAccess";
import type { YouTubeUpload, YouTubeVideoDetails } from "./youtubeUpload";

type PublishStage = "idle" | "generating" | "ready" | "uploading" | "published";
interface PublishSnapshot {
  readonly stage: PublishStage;
  /** 0–100 while generating or uploading. */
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
  startUpload(details: YouTubeVideoDetails, video: Blob): YouTubeUpload;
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
  /** The upload of the current video with these details, kept until it ends so that a new try continues it. */
  let pending: { readonly video: Blob; readonly details: string; readonly upload: YouTubeUpload } | null = null;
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
    pending = null;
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
    // The details travel when the upload is opened: with other details, or another video, it is a new upload.
    const sent = JSON.stringify(details);
    if (pending?.video !== video || pending.details !== sent) pending = { video, details: sent, upload: ports.startUpload(details, video) };
    set({ stage: "uploading", progress: 0, error: null });
    try {
      const url = await pending.upload.send(access.token, controller.signal, (percent) => { if (work === controller) set({ progress: percent }); });
      pending = null;
      set({ stage: "published", progress: 100, url });
    } catch (error) {
      set({ stage: "ready", progress: 100, error: controller.signal.aborted ? null : messageOf(error, "Could not upload the video.") });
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
    access = null; pending = null; snapshot = INITIAL;
    listeners.clear();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    generate, connect, disconnect, publish, cancel, close,
  };
}
