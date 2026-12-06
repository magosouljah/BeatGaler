// The gallery of a visitor without an account: one beat, kept only in this browser (see guestBeatBox). It is a plain
// local view built with the real card, player and editor; it does not use the catalog and sends nothing anywhere.
// A second beat waits here too, and from then on the visitor is asked to create an account.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AddBeatModal from "../../components/AddBeatModal";
import Drawer, { type WebDrawerSave } from "../../components/Drawer";
import Player from "../../components/Player";
import { useAudio } from "../../hooks/useAudio";
import { openInApp } from "../../app/inAppNavigation";
import { track } from "../analytics/analytics";
import { appAlert } from "../../lib/dialog";
import { BEAT_NAME_MAX } from "../../lib/metadataValidation";
import { platform } from "../../platform";
import type { Beat } from "../../types";
import { CatalogBeatCard } from "../library/catalog/CatalogBeatCards";
import { CatalogDropHint } from "../library/catalog/CatalogDropHint";
import { routeDrop } from "../library/catalog/catalogDropRouting";
import { useCatalogFileDrop } from "../library/catalog/useCatalogFileDrop";
import { browserGuestBeatBox, GUEST_BOX_CAPACITY, type GuestBeat, type GuestBeatBox, type GuestBeatMeta } from "./guestBeatBox";
import "../design/GALLERY/gallery.css";
import "../design/GALLERY/product-gallery.css";

const noop = () => {};
const metaOf = (beat: Beat): GuestBeatMeta => ({
  name: beat.name, bpm: beat.bpm, key: beat.key, tags: beat.tags, rating: beat.rating, color: beat.color, color2: beat.color2, image_base64: beat.image_base64 ?? "",
});
/** The stored beat in the shape the card, the player and the editor work with. */
function asBeat(guest: GuestBeat, url: string): Beat {
  const { meta } = guest;
  return {
    id: guest.id, name: meta.name, folder_path: `guest://${guest.id}`, mp3_path: guest.fileName, wav_path: null, playback_path: url,
    bpm: meta.bpm, key: meta.key, needs_resolution: false, tags: [...meta.tags], rating: meta.rating, image_base64: meta.image_base64 || null,
    has_wav: false, has_stems: false, has_samples: false, samples_path: null, has_flp: false, has_als: false, stems_path: null, flp_path: null, als_path: null,
    other_files: [], color: meta.color, color2: meta.color2, has_loop: false, loop_path: null,
  };
}

export default function GuestGallery({ box = browserGuestBeatBox() }: { box?: GuestBeatBox }) {
  const [stored, setStored] = useState<GuestBeat[] | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [review, setReview] = useState<Beat | null>(null);
  const [drawer, setDrawer] = useState<{ beatId: string; mode: "detail" | "edit" } | null>(null);
  const [askAccount, setAskAccount] = useState(false);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [dropped, setDropped] = useState<File | null>(null);
  const audio = useAudio();

  const refresh = useCallback(async () => setStored([...(await box.list())]), [box]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { track("guest_gallery_opened"); }, []);
  // Asking for the account is the step the funnel counts as "wanted a second beat".
  useEffect(() => { if (askAccount) track("guest_second_beat_attempted"); }, [askAccount]);

  // One address per stored file, for the player; released when the beat or the page goes away.
  const urls = useRef(new Map<string, string>());
  const beats = useMemo(() => {
    const kept = new Set((stored ?? []).map((guest) => guest.id));
    for (const [id, url] of urls.current) if (!kept.has(id)) { URL.revokeObjectURL(url); urls.current.delete(id); }
    return (stored ?? []).map((guest) => {
      if (!urls.current.has(guest.id)) urls.current.set(guest.id, URL.createObjectURL(guest.file));
      return asBeat(guest, urls.current.get(guest.id)!);
    });
  }, [stored]);
  useEffect(() => () => { for (const url of urls.current.values()) URL.revokeObjectURL(url); }, []);

  const tagFrequency = useMemo(() => {
    const counts = new Map<string, number>();
    for (const beat of beats) for (const tag of beat.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return counts;
  }, [beats]);
  const full = beats.length >= GUEST_BOX_CAPACITY;
  const unsaved = (stored ?? []).some((guest) => !box.persisted(guest.id));
  const current = beats.find((beat) => beat.id === currentId) ?? null;
  const opened = drawer ? beats.find((beat) => beat.id === drawer.beatId) ?? null : null;

  const openAdd = () => { if (full) setAskAccount(true); else setShowAdd(true); };
  const closeAdd = () => { setDropped(null); setShowAdd(false); };
  // An MP3 or WAV dropped anywhere away from a beat starts the same "Add beat" as the button.
  const drop = useCatalogFileDrop({
    enabled: stored !== null && !showAdd && !review && !drawer,
    onDrop: (event) => {
      const action = routeDrop(event);
      if (action.type === "alert") void appAlert({ title: action.title, message: action.message });
      else if (action.type !== "import") void appAlert({ title: "Create your account", message: "With an account you can drop files and images onto a beat to add them to it." });
      else if (full) setAskAccount(true);
      else { setDropped(action.file); setShowAdd(true); }
    },
  });
  const play = (beat: Beat) => {
    if (audio.state.playingId === beat.id) { audio.togglePause(); return; }
    setCurrentId(beat.id);
    audio.play(beat.id, [beat.playback_path]);
  };
  const step = (by: number) => { if (current && beats.length > 1) play(beats[(beats.indexOf(current) + by + beats.length) % beats.length]); };
  const remove = async (beat: Beat) => {
    if (!window.confirm(`Remove ${beat.name}? It only exists in this browser.`)) return;
    if (audio.state.playingId === beat.id) audio.releaseFile();
    if (currentId === beat.id) setCurrentId(null);
    await box.remove(beat.id);
    await refresh();
  };
  const download = (beat: Beat) => {
    const link = document.createElement("a");
    link.href = beat.playback_path; link.download = beat.mp3_path;
    link.click();
  };
  const cancelReview = () => { if (review) platform.importer.releaseBeat(review.id); setReview(null); };

  const save: WebDrawerSave = async (request) => {
    if (request.kind === "review") {
      // What is kept is what will be imported later: the MP3 (already converted, for a WAV) and the original WAV.
      const { MASTER: master, WAV: wav } = platform.importer.slotFilesForBeat(request.updated.id);
      if (!master) throw new Error("The file is still being prepared or is no longer available. Try again.");
      await box.add({ file: master, fileName: master.name, wav: wav ? { file: wav, fileName: wav.name } : null, meta: metaOf(request.updated) });
      platform.importer.releaseBeat(request.updated.id);
      setReview(null);
      track("guest_beat_added", { position: (await box.list()).length });
      await refresh();
      // The second beat is kept, and it is the moment to say what comes next.
      if ((await box.list()).length >= GUEST_BOX_CAPACITY) setAskAccount(true);
    } else if (request.kind === "edit") {
      if (Object.keys(request.files).length) throw new Error("Create your account to add more files to a beat.");
      await box.update(request.original.id, { meta: metaOf(request.updated) });
      await refresh();
    }
  };

  return (
    <div className="bg-design lab-gallery-page bg-product-gallery" data-guest-gallery="true" data-public-page-ready="true"
      style={{ height: "100dvh", display: "flex", flexDirection: "column", background: "#0c0c0c", overflow: "hidden" }}>
      <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 24px", flexShrink: 0 }}>
        <a href="/" aria-label="BeatGaler home" onClick={openInApp} style={{ color: "#f7f7f7", textDecoration: "none", fontSize: 26, fontWeight: 730, letterSpacing: "-.085em", lineHeight: 1 }}>beat galer</a>
        <nav style={{ display: "flex", gap: 18, fontSize: 13 }}>
          <a href="/gallery" onClick={openInApp} style={{ color: "#999", textDecoration: "none" }}>Log in</a>
          <a href="/signup" onClick={openInApp} style={{ color: "#eee", textDecoration: "none" }}>Sign up</a>
        </nav>
      </header>
      <div className="lab-gallery-main" data-library-scroll="true" aria-busy={stored === null} style={{ flex: 1, width: "100%", overflowY: "auto", paddingBottom: current ? 140 : 90 }}>
        {unsaved && <p role="alert" style={{ margin: "0 0 18px", padding: "10px 14px", borderRadius: 10, border: "1px solid #7a6525", background: "#302913", color: "#f0d77d", fontSize: 12 }}>
          This browser could not save your beat. It will be lost when you close this page: <a href="/signup" onClick={openInApp} style={{ color: "inherit", textDecoration: "underline" }}>create your account</a> to keep it.
        </p>}
        {stored !== null && beats.length === 0 && (
          <div className="lab-empty">
            <strong>Empty Gallery</strong>
            <span>Drop an MP3 or WAV here, or choose a file. No account needed.</span>
            <button type="button" onClick={openAdd}>Add beat</button>
          </div>
        )}
        {beats.length > 0 && (
          <div className="lab-gallery-grid">
            {beats.map((beat) => (
              <div key={beat.id} data-card={beat.id}>
                <CatalogBeatCard beat={beat} playbackInteractive tagFrequency={tagFrequency} showIncompleteWarnings={false}
                  playing={audio.state.playingId === beat.id && audio.state.isPlaying} selected={false} selectedCount={0} selectMode={false} networkOnline
                  onBulkEdit={noop} onBulkDelete={noop} onPlay={play} onWarm={noop}
                  onDetail={(b) => setDrawer({ beatId: b.id, mode: "detail" })} onEdit={(b) => setDrawer({ beatId: b.id, mode: "edit" })}
                  onDelete={(b) => void remove(b)} onAddToQueue={play} onCloudFiles={download} onToggleSelect={noop} />
              </div>
            ))}
          </div>
        )}
      </div>
      {askAccount && (
        <div role="dialog" aria-label="Create your account" style={{ position: "fixed", left: "50%", bottom: current ? 96 : 76, transform: "translateX(-50%)", zIndex: 60, width: "min(520px, calc(100vw - 32px))", padding: "16px 18px", borderRadius: 14, border: "1px solid #2a2a2a", background: "#161616", boxShadow: "0 12px 34px rgba(0,0,0,.5)" }}>
          <strong style={{ display: "block", fontSize: 14, color: "#eee" }}>Create your account to keep adding beats</strong>
          <p style={{ margin: "6px 0 14px", fontSize: 12, lineHeight: 1.5, color: "#999" }}>It&apos;s free. The beats you added here come with you.</p>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", alignItems: "center" }}>
            <button type="button" onClick={() => setAskAccount(false)} style={{ background: "none", border: "none", color: "#777", fontSize: 12, cursor: "pointer" }}>Not now</button>
            <a href="/gallery" onClick={openInApp} style={{ color: "#ccc", fontSize: 13, textDecoration: "none" }}>Log in</a>
            <a href="/signup" onClick={openInApp} style={{ padding: "8px 16px", borderRadius: 40, background: "#eee", color: "#111", fontSize: 13, fontWeight: 600, textDecoration: "none" }}>Sign up</a>
          </div>
        </div>
      )}
      {!current && beats.length > 0 && (
        <div style={{ position: "fixed", bottom: 24, left: "50%", transform: "translateX(-50%)", zIndex: 45 }}>
          <button type="button" onClick={openAdd} style={{ padding: "9px 20px", borderRadius: 40, background: "#161616", border: "1px solid #242424", color: "#999", fontSize: 13, cursor: "pointer", boxShadow: "0 4px 24px rgba(0,0,0,0.6)" }}>+ Add beat</button>
        </div>
      )}
      {drop.active && !drop.targetId && <CatalogDropHint bottom={current ? 86 : 24} onBeats={false} />}
      {showAdd && <AddBeatModal key={dropped ? "drop" : "pick"} initialFile={dropped ?? undefined} onClose={closeAdd} existingBeats={[]} maxNameChars={BEAT_NAME_MAX}
        onAdd={([beat]) => { closeAdd(); setReview(beat); }}
        onCandidateHydrated={(beat) => setReview((now) => (now && now.id === beat.id ? beat : now))} />}
      {review && (
        <Drawer beat={review} mode="edit" tagSuggestions={[...tagFrequency.keys()]} reviewInfo={{ current: 1, total: 1 }} closeAfterSave={false}
          onClose={cancelReview} onSkipCurrent={cancelReview} onSkipAll={cancelReview} isReviewNameTaken={() => false} maxNameChars={BEAT_NAME_MAX} onWebSave={save} onReleaseAudio={noop} />
      )}
      {opened && drawer && (
        <Drawer beat={opened} mode={drawer.mode} tagSuggestions={[...tagFrequency.keys()]} onClose={() => setDrawer(null)} maxNameChars={BEAT_NAME_MAX} onWebSave={save} onReleaseAudio={noop} />
      )}
      {current && (
        <Player beat={current} playing={audio.state.isPlaying} progress={audio.state.progress} duration={audio.state.duration} volume={audio.state.volume} queue={[]} currentIndex={-1}
          showQueue={false} canShowQueue={false} shuffleEnabled={false} repeatMode="off"
          onToggle={audio.togglePause} onSeek={audio.seek} onPrev={() => step(-1)} onNext={() => step(1)} onVolumeChange={audio.setVolume}
          onToggleShuffle={noop} onCycleRepeat={noop} onToggleQueue={noop} onPlayQueueIndex={noop} canAddBeat onAddBeat={openAdd}
          onDetail={(b) => setDrawer({ beatId: b.id, mode: "detail" })} onEdit={(b) => setDrawer({ beatId: b.id, mode: "edit" })} onDelete={(b) => void remove(b)} onAddToQueue={noop} />
      )}
    </div>
  );
}
