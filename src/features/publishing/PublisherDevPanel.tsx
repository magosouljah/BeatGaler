// P-1: the plainest possible face of the Publisher, only in a development build (publisherSwitch). It exists to prove
// the three steps end to end (generate, connect, publish); P-4 replaces it with the real Publisher.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { UiButton, UiDialog, UiFeedback, UiField } from "../../components/ui/DesignPrimitives";
import { createPublishSession, type PublishSession } from "./publishSession";
import { loadPublisherSources, type PublisherCatalogPorts } from "./publisherSources";
import { renderStillBeatVideo } from "./stillVideoEngine";
import { connectYouTube, prepareYouTubeAccess, revokeYouTube } from "./youtubeAccess";
import { createYouTubeUpload, type YouTubeVisibility } from "./youtubeUpload";

interface PublisherDevPanelProps {
  beat: { id: string; name: string; tags: string[] };
  catalog: PublisherCatalogPorts;
  onClose: () => void;
}

export default function PublisherDevPanel({ beat, catalog, onClose }: PublisherDevPanelProps) {
  const [session, setSession] = useState<PublishSession | null>(null);
  useEffect(() => {
    const created = createPublishSession({
      loadSources: () => loadPublisherSources(beat.id, catalog),
      render: renderStillBeatVideo, connect: connectYouTube, startUpload: createYouTubeUpload, revoke: revokeYouTube,
    });
    setSession(created);
    // Without a Google client the generation can still be tried; connecting explains what is missing.
    void prepareYouTubeAccess().catch(() => {});
    return () => created.close();
  }, [beat.id, catalog]);
  return session && <Panel beat={beat} session={session} onClose={onClose} />;
}

function Panel({ beat, session, onClose }: { beat: PublisherDevPanelProps["beat"]; session: PublishSession; onClose: () => void }) {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [image, setImage] = useState<File | null>(null);
  const [title, setTitle] = useState(beat.name);
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState(beat.tags.join(", "));
  const [visibility, setVisibility] = useState<YouTubeVisibility>("private");
  const [publishAt, setPublishAt] = useState("");
  const preview = useMemo(() => (state.video ? URL.createObjectURL(state.video.blob) : null), [state.video]);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const busy = state.stage === "generating" || state.stage === "uploading";
  const publish = () => void session.publish({
    title: title.trim(), description,
    tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean),
    visibility, publishAt: visibility === "public" && publishAt ? new Date(publishAt).toISOString() : null,
  });

  return (
    <UiDialog open title="Publish to YouTube" description={`Development preview · ${beat.name}`} onClose={onClose} dismissible={!busy}
      actions={<>
        {busy ? <UiButton onClick={session.cancel}>Cancel</UiButton> : <UiButton onClick={onClose}>Close</UiButton>}
        <UiButton variant="primary" onClick={publish} loading={state.stage === "uploading"} disabled={state.stage !== "ready" || !state.channel || !title.trim()}>Publish</UiButton>
      </>}>
      <section aria-label="Video" data-publisher-stage={state.stage}>
        <label className="bg-label" htmlFor="publisher-image">Image (leave empty to use the beat's cover)</label>
        <input id="publisher-image" className="bg-field" type="file" accept="image/*" disabled={busy} onChange={(event) => setImage(event.target.files?.[0] ?? null)} />
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 14 }}>
          <UiButton onClick={() => void session.generate(image)} loading={state.stage === "generating"} disabled={busy}>{state.video ? "Generate again" : "Generate video"}</UiButton>
          {busy && <span role="status">{state.stage === "uploading" ? `Uploading ${state.progress}%` : `${state.progress}%`}</span>}
          {state.video && <span data-publisher-video-bytes={state.video.blob.size}>{(state.video.blob.size / 1_048_576).toFixed(1)} MB · generated in {Math.round(state.video.generatedInMs / 1000)} s</span>}
        </div>
        {preview && <video src={preview} controls style={{ width: "100%", marginTop: 14, borderRadius: 8, background: "#000" }} />}
      </section>
      <section aria-label="Channel" style={{ marginTop: 20 }}>
        {state.channel
          ? <div style={{ display: "flex", alignItems: "center", gap: 12 }}><span>Channel: <strong>{state.channel.name}</strong></span><UiButton variant="ghost" onClick={() => void session.disconnect()} disabled={busy}>Disconnect</UiButton></div>
          : <UiButton onClick={() => void session.connect()} loading={state.connecting}>Connect YouTube</UiButton>}
      </section>
      <section aria-label="Details" style={{ marginTop: 20 }}>
        <UiField label="Title" value={title} maxLength={100} onChange={(event) => setTitle(event.target.value)} />
        <div className="bg-field-wrap">
          <label className="bg-label" htmlFor="publisher-description">Description</label>
          <textarea id="publisher-description" className="bg-field" rows={3} maxLength={5000} value={description} onChange={(event) => setDescription(event.target.value)} />
        </div>
        <UiField label="Tags (comma separated)" value={tags} onChange={(event) => setTags(event.target.value)} />
        <div className="bg-field-wrap">
          <label className="bg-label" htmlFor="publisher-visibility">Visibility</label>
          <select id="publisher-visibility" className="bg-field" value={visibility} onChange={(event) => setVisibility(event.target.value as YouTubeVisibility)}>
            <option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option>
          </select>
        </div>
        {visibility === "public" && <UiField label="Schedule (optional)" type="datetime-local" value={publishAt} onChange={(event) => setPublishAt(event.target.value)} />}
      </section>
      {state.error && <UiFeedback tone="error" role="alert">{state.error}</UiFeedback>}
      {state.url && <UiFeedback tone="success">Published: <a href={state.url} target="_blank" rel="noreferrer">{state.url}</a></UiFeedback>}
    </UiDialog>
  );
}
