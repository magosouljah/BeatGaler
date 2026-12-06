// Joins the gallery with the Publisher: the beats chosen there, the library's presets and the queue that generates
// and uploads. Loaded only in a development build (publisherSwitch) until the Publisher is released.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { Beat } from "../../types";
import { getBeatGalerAccountInfo } from "../auth/webSession";
import { getProceduralBeatBackgroundDataUrl } from "../../lib/proceduralBeatBackground";
import type { BeatMetadata } from "./publishPlan";
import { createPublishQueue, type PublishQueue } from "./publishQueue";
import { createPublisherPresetStore } from "./publisherPresets";
import { loadPublisherSources, type PublisherCatalogPorts } from "./publisherSources";
import { renderStillBeatVideo } from "./stillVideoEngine";
import PublisherV3, { type PublisherViewBeat } from "./ui/PublisherV3";
import { connectYouTube, prepareYouTubeAccess, revokeYouTube } from "./youtubeAccess";
import { createYouTubeUpload } from "./youtubeUpload";

interface PublisherPanelProps {
  /** The beats to publish, in the order they were chosen. */
  beats: readonly Beat[];
  catalog: PublisherCatalogPorts;
  onClose: () => void;
}

/** What is shown while a cover is still loading, or where the generated picture cannot be drawn. */
const NO_COVER = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#1c1c1c"/></svg>')}`;

export default function PublisherPanel({ beats, catalog, onClose }: PublisherPanelProps) {
  const [queue, setQueue] = useState<PublishQueue | null>(null);
  useEffect(() => {
    const created = createPublishQueue({
      loadSources: (beatId) => loadPublisherSources(beatId, catalog),
      render: renderStillBeatVideo, connect: connectYouTube, startUpload: createYouTubeUpload, revoke: revokeYouTube,
    });
    setQueue(created);
    // Google's script is loaded ahead of the click that connects. Without a Google client, connecting says what is missing.
    void prepareYouTubeAccess().catch(() => {});
    return () => created.close();
  }, [catalog]);

  const [username, setUsername] = useState("");
  useEffect(() => {
    let current = true;
    void getBeatGalerAccountInfo().then((account) => { if (current) setUsername(account.username); }).catch(() => { /* the @Username variable stays empty */ });
    return () => { current = false; };
  }, []);

  const presetStore = useMemo(() => createPublisherPresetStore(catalog.mutations), [catalog]);
  const [presets, setPresets] = useState<Record<string, BeatMetadata>>({});
  const [presetError, setPresetError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    presetStore.load().then((loaded) => { if (current) setPresets(loaded); }, () => { if (current) setPresetError("Could not load your presets."); });
    return () => { current = false; };
  }, [presetStore]);
  // Shown at once; if the server does not take it, the Publisher says so and the preset stays on screen to try again.
  const keepPresets = (next: Record<string, BeatMetadata>) => {
    setPresets(next); setPresetError(null);
    presetStore.save(next).then(setPresets, () => setPresetError("Could not save the preset. Check your connection and save it again."));
  };

  const shown = useMemo(() => beats.map((beat): PublisherViewBeat => ({
    id: beat.id, title: beat.name, bpm: beat.bpm, key: beat.key, tags: beat.tags,
    // A beat without cover is shown with the picture the gallery generates for it. That picture is not a cover: it never becomes a video.
    cover: beat.image_preview_base64 ?? beat.image_base64 ?? (beat.artwork_pending ? null : getProceduralBeatBackgroundDataUrl(beat.id)) ?? NO_COVER,
    hasCover: Boolean(beat.image_base64 || beat.artwork_pending),
  })), [beats]);

  // Placed on the page itself, so it covers the whole gallery, toolbar included.
  return queue && createPortal(<Connected queue={queue} beats={shown} username={username} presets={presets} presetError={presetError} onPresets={keepPresets} onClose={onClose} />, document.body);
}

function Connected({ queue, ...view }: { queue: PublishQueue; beats: readonly PublisherViewBeat[]; username: string; presets: Record<string, BeatMetadata>; presetError: string | null; onPresets: (presets: Record<string, BeatMetadata>) => void; onClose: () => void }) {
  const state = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  return (
    <PublisherV3 {...view} queue={state}
      onConnect={() => void queue.connect()} onDisconnect={() => void queue.disconnect()}
      onPublish={(items) => void queue.publish(items)} onCancel={queue.cancel} />
  );
}
