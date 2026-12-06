import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import type { Beat } from "../types";
import { Artwork, Stars, TagEditor, TagPill } from "./ui";
import ImageCropModal from "./ImageCropModal";
import { sanitizeUserVisibleText } from "../lib/userVisibleError";
import { platform } from "../platform";
import type { PlatformCloudCommitProgress, PlatformBeatEditFiles, PlatformBeatEditSlotKind, PlatformImportSlotKind } from "../platform/contracts";
import { cleanTags, validateBpm, validateMusicKey } from "../lib/metadataValidation";
import { getReviewFooterState, reviewHeaderLabel } from "../features/components/componentLogic";

type TagsMode = "add" | "replace" | "remove";
type SaveProgress = (progress: PlatformCloudCommitProgress) => void;
export type WebDrawerSave = (request:
  | { kind: "edit"; original: Beat; updated: Beat; files: PlatformBeatEditFiles; artworkRemoved: boolean; onProgress: SaveProgress }
  | { kind: "bulk"; updates: Partial<Beat>; options?: { tagsMode: TagsMode } }
  | { kind: "review"; updated: Beat; onProgress: SaveProgress }
) => Promise<void> | void;

interface Props {
  beat: Beat;
  mode: "detail" | "edit";
  tagSuggestions?: string[];
  onClose: () => void;
  onSaved?: (updated: Beat, onProgress?: SaveProgress) => Promise<void> | void;
  onReleaseAudio: () => void;
  selectedBeats?: Beat[];
  /** Tamaño de la selección global (puede superar a los beats residentes de selectedBeats). */
  selectedCount?: number;
  onBulkSaved?: (updates: Partial<Beat>, options?: { tagsMode?: "add" | "replace" | "remove" }) => void;
  reviewInfo?: { current: number; total: number | null };
  closeAfterSave?: boolean;
  onSkipCurrent?: () => void;
  onSkipAll?: () => void;
  onSaveAll?: (currentUpdated: Beat) => Promise<void> | void;
  isReviewNameTaken?: (name: string, beatId: string) => boolean;
  mutationAllowed?: boolean;
  /** Límite de caracteres Unicode del nombre (catálogo PostgreSQL: 50). Nunca se recorta: se rechaza el guardado. */
  maxNameChars?: number;
  onCloudMutationCommit?: (
    updated: Beat,
    options: { syncMetadata: boolean; reason: string },
  ) => Promise<void>;
  onWebSave?: WebDrawerSave;
}

export default function Drawer({ beat, mode, tagSuggestions = [], onClose, onSaved, selectedBeats, selectedCount, onBulkSaved, reviewInfo, closeAfterSave = true, onSkipCurrent, onSkipAll, onSaveAll, isReviewNameTaken, mutationAllowed = true, onCloudMutationCommit, onWebSave, maxNameChars }: Props) {
  const [data, setData] = useState<Beat>({ ...beat });
  const [saving, setSaving] = useState(false);
  const [saveProgress, setSaveProgress] = useState<PlatformCloudCommitProgress | null>(null);
  const [reviewSlotNames, setReviewSlotNames] = useState<Partial<Record<PlatformImportSlotKind, string>>>(() => {
    const slots = platform.capabilities.reviewBeatCloudCommit ? platform.importer.slotFilesForBeat(beat.id) : {};
    return Object.fromEntries(Object.entries(slots).map(([kind, file]) => [kind, file?.name]));
  });
  const [error, setError] = useState<string | null>(null);
  const [duplicateNameError, setDuplicateNameError] = useState(false);
  const [bulkFields, setBulkFields] = useState<Set<string>>(new Set());
  const [bulkTagsMode, setBulkTagsMode] = useState<"add" | "replace" | "remove">("add");
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [cropSrc, setCropSrc] = useState<string | null>(null);
  const isEdit = mode === "edit";
  const bulkCount = selectedCount ?? selectedBeats?.length ?? 0;
  const isBulk = bulkCount > 1;
  const imgRef = useRef<HTMLInputElement>(null);
  const displayedBeatIdRef = useRef(beat.id);
  const ratingEditedRef = useRef(false); // E86: el usuario ya eligió estrellas a mano (la hidratación del ID3 no las pisa)
  const [pendingWebEdit, setPendingWebEdit] = useState<PlatformBeatEditFiles>({});
  const bpmValidation = validateBpm(data.bpm);
  const keyValidation = validateMusicKey(data.key);

  const commonTags = useMemo(() => {
    // Con selección parcialmente residente no se conocen las etiquetas comunes del total.
    if (!isBulk || !selectedBeats?.length || selectedBeats.length < bulkCount) return [];
    const first = Array.from(new Set(selectedBeats[0].tags.map(t => t.trim().toLowerCase()).filter(Boolean)));
    return first.filter(tag => selectedBeats.slice(1).every(b =>
      b.tags.some(t => t.trim().toLowerCase() === tag)
    ));
  }, [isBulk, selectedBeats, bulkCount]);

  useEffect(() => {
    if (isBulk) {
      setData({ ...beat, tags: [] });
      return;
    }
    if (platform.capabilities.reviewBeatCloudCommit) {
      const slots = platform.importer.slotFilesForBeat(beat.id);
      setReviewSlotNames(Object.fromEntries(Object.entries(slots).map(([kind, file]) => [kind, file?.name])));
    }
    if (displayedBeatIdRef.current === beat.id) {
      setData(current => ({
        ...current,
        mp3_path: current.mp3_path || beat.mp3_path,
        playback_path: current.playback_path || beat.playback_path,
        bpm: current.bpm || beat.bpm,
        key: current.key || beat.key,
        tags: current.tags.length > 0 ? current.tags : beat.tags,
        image_base64: current.image_base64 || beat.image_base64,
        image_preview_base64: current.image_preview_base64 || beat.image_preview_base64,
        // E86: las estrellas del ID3 llegan al hidratar la revisión; si el usuario ya las tocó, prevalece su elección.
        rating: reviewInfo && !ratingEditedRef.current ? (beat.rating || current.rating) : current.rating,
      }));
      return;
    }
    displayedBeatIdRef.current = beat.id;
    ratingEditedRef.current = false;
    setData({ ...beat });
    setPendingWebEdit({});
    setDuplicateNameError(false);
  }, [beat, isBulk]);

  const toggleBulkField = (f: string) =>
    setBulkFields(s => { const n = new Set(s); n.has(f) ? n.delete(f) : n.add(f); return n; });

  const handleReviewSlotPick = useCallback(async (kind: PlatformImportSlotKind) => {
    if (saving) return;
    try {
      const file = await platform.importer.pickSlotFile(beat.id, kind);
      if (file) setReviewSlotNames(current => ({ ...current, [kind]: file.name }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [beat.id, saving]);

  const handleWebEditFilePick = useCallback(async (kind: PlatformBeatEditSlotKind) => {
    if (saving) return;
    try {
      const file = await platform.editor.pickFile(kind);
      if (file) setPendingWebEdit(current => ({ ...current, [kind]: file }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [saving]);

  const handleSave = useCallback(async (reviewAction: "next" | "all" = "next") => {
    if (!mutationAllowed) {
      setError("Connect to the internet before saving changes. Offline mode is read-only.");
      return;
    }
    const requestedName = data.name.trim();
    if (maxNameChars !== undefined && Array.from(requestedName).length > maxNameChars) {
      setError(`Maximum ${maxNameChars} characters in the name (this one has ${Array.from(requestedName).length}).`);
      return;
    }
    if (reviewInfo && isReviewNameTaken?.(requestedName, beat.id)) {
      setDuplicateNameError(true);
      setError(`A beat named "${requestedName}" already exists. Change the name to continue.`);
      return;
    }

    const cleanedTags = cleanTags(data.tags);
    const bpmCheck = validateBpm(data.bpm);
    const keyCheck = validateMusicKey(data.key);
    if (bpmCheck.valid === false) {
      setError(`Invalid BPM — ${bpmCheck.reason}`);
      return;
    }
    if (keyCheck.valid === false) {
      setError(`Invalid key — ${keyCheck.reason}`);
      return;
    }
    const validatedData: Beat = {
      ...data,
      tags: cleanedTags.tags,
      bpm: bpmCheck.normalized,
      key: keyCheck.normalized,
    };
    setData(validatedData);
    setSaving(true);
    setSaveProgress(null);
    setError(null);
    try {
      if (platform.capabilities.reviewBeatCloudCommit && reviewInfo && !isBulk) {
        const updated = { ...validatedData, cloud_status: "PENDING_UPLOAD" };
        if (reviewAction === "all" && onSaveAll) await onSaveAll(updated);
        else {
          if (onWebSave) await onWebSave({ kind: "review", updated, onProgress: setSaveProgress });
          else await onSaved?.(updated, setSaveProgress);
          if (closeAfterSave) onClose();
        }
        return;
      }
      if (onWebSave && !reviewInfo && !isBulk) {
        await onWebSave({ kind: "edit", original: beat, updated: validatedData, files: pendingWebEdit, artworkRemoved: Boolean(beat.image_base64) && !validatedData.image_base64, onProgress: setSaveProgress });
        setPendingWebEdit({});
        await onSaved?.(validatedData);
        if (closeAfterSave) onClose();
        return;
      }
      if (platform.capabilities.browserCloudEditing && !reviewInfo && !isBulk && !onCloudMutationCommit) {
        const committed = await platform.editor.commit(
          beat,
          validatedData,
          pendingWebEdit,
          progress => setSaveProgress(progress),
        );
        setPendingWebEdit({});
        await onSaved?.(committed);
        if (closeAfterSave) onClose();
        return;
      }
      if (isBulk && (onWebSave || onBulkSaved)) {
        const updates: Partial<Beat> = {};
        const tagsInput = Array.from(new Set(validatedData.tags.map(t => t.trim().toLowerCase()).filter(Boolean)));
        if (bulkFields.has("tags")) updates.tags = tagsInput;
        if (bulkFields.has("rating")) updates.rating = validatedData.rating;
        if (bulkFields.has("bpm")) updates.bpm = validatedData.bpm;
        if (bulkFields.has("key")) updates.key = validatedData.key;
        const options = bulkFields.has("tags") ? { tagsMode: bulkTagsMode } : undefined;
        if (onWebSave) {
          await onWebSave({ kind: "bulk", updates, options });
          onClose();
          return;
        }
        onBulkSaved?.(updates, options);
        onClose();
        return;
      }

      if (isBulk) return;
      const finalUpdated = { ...validatedData, playback_path: validatedData.mp3_path || validatedData.playback_path, other_files: [] };
      const metadataChanged =
        finalUpdated.name !== beat.name ||
        finalUpdated.bpm !== beat.bpm ||
        finalUpdated.key !== beat.key ||
        finalUpdated.rating !== beat.rating ||
        finalUpdated.image_base64 !== beat.image_base64 ||
        JSON.stringify(finalUpdated.tags) !== JSON.stringify(beat.tags);
      if (metadataChanged && finalUpdated.telegram_file_id && onCloudMutationCommit) {
        await onCloudMutationCommit(finalUpdated, { syncMetadata: true, reason: "drawer-metadata-save" });
      }
      await onSaved?.(finalUpdated);
      if (closeAfterSave) onClose();
    } catch (e: any) {
      setError(String(e));
    } finally {
      setSaving(false);
      setSaveProgress(null);
    }
  }, [beat, data, pendingWebEdit, isBulk, bulkFields, bulkTagsMode, onBulkSaved, onSaved, onClose, closeAfterSave, reviewInfo, onSaveAll, isReviewNameTaken, mutationAllowed, onCloudMutationCommit, onWebSave]);

  useEffect(() => {
    if (!isEdit && !isBulk) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Enter") return;
      const target = e.target as HTMLElement;
      if (target?.closest("[data-prevent-enter-save='true']")) return;
      if ((e.target as HTMLElement).tagName === "TEXTAREA") return;
      e.preventDefault();
      void handleSave("next");
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isEdit, isBulk, handleSave]);

  const handleImageFile = (file: File) => {
    if (file.type && !file.type.startsWith("image/")) {
      setError("Artwork must be an image file.");
      return;
    }
    const reader = new FileReader();
    reader.onload = e => {
      const result = e.target?.result;
      if (typeof result !== "string" || !/^data:image\//i.test(result) || result.length < 32) {
        setError("Could not decode the selected artwork image.");
        return;
      }
      setCropSrc(result);
      setError(null);
    };
    reader.onerror = () => {
      setError(`Could not read artwork: ${String(reader.error ?? "FileReader failed")}`);
    };
    reader.readAsDataURL(file);
  };

  const handlePickArtwork = () => imgRef.current?.click();

  const changeBulkTagsMode = (mode: "add" | "replace" | "remove") => {
    setBulkTagsMode(mode);
    setData(d => ({ ...d, tags: [] }));
  };

  const BulkCheck = ({ field, label }: { field: string; label: string }) => isBulk ? (
    <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", marginBottom: 6 }}>
      <input type="checkbox" checked={bulkFields.has(field)} onChange={() => toggleBulkField(field)}
        style={{ width: 13, height: 13, accentColor: "#fff", cursor: "pointer" }} />
      <span style={{ fontSize: 11, color: "#888", letterSpacing: 0.8 }}>{label}</span>
    </label>
  ) : <div style={{ fontSize: 12, color: "#aaa", letterSpacing: 1, marginBottom: 6, fontWeight: 600 }}>{label}</div>;

  return (
    <>
      <div onClick={reviewInfo ? undefined : onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", zIndex: 300, backdropFilter: "blur(4px)" }} />
      <div style={{ position: "fixed", right: 0, top: 0, bottom: 0, width: 340, background: "#0f0f0f", borderLeft: "1px solid #1a1a1a", zIndex: 310, display: "flex", flexDirection: "column", animation: "drawerIn 0.22s ease" }}>
        <div style={{ padding: "18px 22px", borderBottom: "1px solid #1a1a1a", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <span style={{ fontWeight: 500, fontSize: 14, color: "#e0e0e0" }}>
              {reviewHeaderLabel({ reviewCurrent: reviewInfo?.current, reviewTotal: reviewInfo?.total, isBulk, selectedBeatsCount: bulkCount, isEdit })}
            </span>
            {isBulk && <div style={{ fontSize: 11, color: "#777", marginTop: 2 }}>Check fields to apply to all</div>}
          </div>
          {reviewInfo ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <button onClick={onSkipCurrent ?? onClose} title="Skip only this beat" style={{ background: "none", border: "none", color: "#aaa", fontSize: 12, cursor: "pointer" }}>Skip beat</button>
              <button onClick={onSkipAll ?? onClose} title="Cancel the remaining import" style={{ background: "none", border: "none", color: "#666", fontSize: 12, cursor: "pointer" }}>Cancel import</button>
            </div>
          ) : <button onClick={onClose} title="Close" aria-label="Close" style={{ background: "none", border: "none", color: "#777", fontSize: 22, lineHeight: 1, padding: "6px 10px", margin: "-6px -10px", cursor: "pointer" }}>×</button>}
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: 22 }}>
          {!isBulk && (
            <>
              <div data-beatgaler-drop-owner="local" data-artwork-drop
                onDragOver={e => { e.preventDefault(); e.stopPropagation(); setDropTarget("artwork"); }}
                onDragLeave={e => { e.preventDefault(); setDropTarget(null); }}
                onDrop={e => {
                  e.preventDefault(); e.stopPropagation(); setDropTarget(null);
                  const file = e.dataTransfer.files?.[0];
                  if (file) handleImageFile(file);
                  else {
                    setError("The image drop reached BeatGaler, but macOS provided no readable file. Use Add cover to select it.");
                  }
                }}
                style={{ borderRadius: 10, outline: dropTarget === "artwork" ? "1px solid #666" : "1px solid transparent", outlineOffset: 3 }}>
                <Artwork beat={data} size={296} playing={false} />
              </div>
              {isEdit && (
                <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                  <button onClick={() => void handlePickArtwork()} style={{ flex: 1, padding: "7px 12px", background: "#1a1a1a", border: "1px solid #252525", borderRadius: 7, color: "#ccc", fontSize: 12, cursor: "pointer" }}>{data.image_base64 ? "Change cover" : "Add cover"}</button>
                  {data.image_base64 && <>
                    <button onClick={() => setCropSrc(data.image_base64 || null)} style={{ padding: "7px 12px", background: "#1a1a1a", border: "1px solid #2a2a2a", borderRadius: 7, color: "#ffd66b", fontSize: 12, cursor: "pointer" }}>Recortar</button>
                    <button onClick={() => setData(d => ({ ...d, image_base64: null, image_preview_base64: null, image_crop: null }))} style={{ padding: "7px 12px", background: "#1a1a1a", border: "1px solid #2a1a1a", borderRadius: 7, color: "#f87171", fontSize: 12, cursor: "pointer" }}>Remove</button>
                  </>}
                </div>
              )}
              <input ref={imgRef} type="file" accept="image/jpeg,image/png,image/webp,image/bmp,image/gif,image/avif" style={{ display: "none" }} onChange={e => { const file = e.target.files?.[0]; if (file) handleImageFile(file); e.currentTarget.value = ""; }} />
            </>
          )}

          {!isBulk && <div style={{ marginTop: 16 }}>
            {isEdit ? <div>
              <input value={data.name} onChange={e => { setData(d => ({ ...d, name: e.target.value })); if (duplicateNameError) { setDuplicateNameError(false); setError(null); } }} aria-invalid={duplicateNameError}
                style={{ background: "#181818", border: duplicateNameError ? "1px solid #ef4444" : "1px solid #252525", boxShadow: duplicateNameError ? "0 0 0 2px rgba(239,68,68,0.14)" : "none", borderRadius: 8, padding: "8px 12px", color: "#fff", fontSize: 17, fontWeight: 500, width: "100%", outline: "none" }} />
              {duplicateNameError && <div style={{ marginTop: 6, color: "#ef6464", fontSize: 11 }}>A beat with this name already exists. Change the name to continue.</div>}
            </div> : <div style={{ fontWeight: 500, fontSize: 19, color: "#fff" }}>{data.name}</div>}
          </div>}

          <div style={{ marginTop: 14 }}><BulkCheck field="rating" label="RATING" /><Stars n={data.rating} onChange={(isEdit || isBulk) ? v => { ratingEditedRef.current = true; setData(d => ({ ...d, rating: v })); } : undefined} /></div>

          <div style={{ marginTop: 14, background: "#161616", borderRadius: 8, padding: "14px", border: "1px solid #1e1e1e" }}>
            <BulkCheck field="tags" label={isBulk ? `TAGS (${bulkTagsMode.toUpperCase()})` : "TAGS"} />
            {isBulk && bulkFields.has("tags") && <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
              {(["add", "replace", "remove"] as const).map(mode => <button key={mode} onClick={() => changeBulkTagsMode(mode)} style={{ padding: "4px 10px", borderRadius: 999, border: `1px solid ${bulkTagsMode === mode ? "#4a2a2a" : "#242424"}`, background: bulkTagsMode === mode ? "#2a1717" : "transparent", color: bulkTagsMode === mode ? "#ef9a9a" : "#666", fontSize: 10, cursor: "pointer" }}>{mode === "add" ? "Add tags" : mode === "replace" ? "Replace tags" : "Remove tags"}</button>)}
            </div>}
            {isBulk && bulkFields.has("tags") && bulkTagsMode === "remove" ? (
              <div data-prevent-enter-save="true">
                <div style={{ fontSize: 10, color: commonTags.length ? "#888" : "#f59e0b", marginBottom: 9, lineHeight: 1.5 }}>{commonTags.length ? "Click the common tags you want to delete. Red and crossed-out tags will be removed from every selected beat." : "These beats do not have any tags in common."}</div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {commonTags.map(tag => {
                    const normalized = tag.trim().toLowerCase();
                    const marked = data.tags.some(t => t.trim().toLowerCase() === normalized);
                    return <button key={normalized} type="button" aria-pressed={marked} onClick={() => setData(d => ({ ...d, tags: marked ? d.tags.filter(t => t.trim().toLowerCase() !== normalized) : [...d.tags, normalized] }))}
                      style={{ padding: "4px 10px", borderRadius: 999, border: `1px solid ${marked ? "#7f1d1d" : "#2a2a2a"}`, background: marked ? "rgba(248,113,113,0.14)" : "transparent", color: marked ? "#f87171" : "#aaa", textDecoration: marked ? "line-through" : "none", fontSize: 11, cursor: "pointer" }}>{tag}</button>;
                  })}
                </div>
              </div>
            ) : (isEdit || isBulk) ? <TagEditor tags={data.tags} suggestions={tagSuggestions} onChange={tags => setData(d => ({ ...d, tags }))} /> : <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>{data.tags.length ? data.tags.map(t => <TagPill key={t} label={t} />) : <span style={{ fontSize: 12, color: "#444" }}>No tags</span>}</div>}
          </div>

          <div style={{ marginTop: 10, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div style={{ background: "#161616", borderRadius: 8, padding: "12px 14px", border: `1px solid ${bpmValidation.valid ? "#1e1e1e" : "#7f1d1d"}` }}>
              <BulkCheck field="bpm" label="BPM" />
              {(isEdit || isBulk) ? <input value={data.bpm} inputMode="decimal" aria-invalid={!bpmValidation.valid} onChange={e => setData(d => ({ ...d, bpm: e.target.value }))} onBlur={() => { const checked = validateBpm(data.bpm); if (checked.valid) setData(d => ({ ...d, bpm: checked.normalized })); }} style={{ background: "none", border: "none", outline: "none", color: bpmValidation.valid ? "#fff" : "#fca5a5", fontSize: 16, fontWeight: 500, width: "100%", marginTop: 2 }} /> : <div style={{ fontSize: 16, fontWeight: 500, color: "#fff", marginTop: 2 }}>{data.bpm || "—"}</div>}
              {bpmValidation.valid === false && <div style={{ color: "#f87171", fontSize: 9, lineHeight: 1.4, marginTop: 5 }}>{bpmValidation.reason}</div>}
              {bpmValidation.valid && (isEdit || isBulk) && <div style={{ color: "#4d4d4d", fontSize: 9, marginTop: 5 }}>60–300</div>}
            </div>
            <div style={{ background: "#161616", borderRadius: 8, padding: "12px 14px", border: `1px solid ${keyValidation.valid ? "#1e1e1e" : "#7f1d1d"}` }}>
              <BulkCheck field="key" label="KEY" />
              {(isEdit || isBulk) ? <input value={data.key} aria-invalid={!keyValidation.valid} onChange={e => setData(d => ({ ...d, key: e.target.value }))} onBlur={() => { const checked = validateMusicKey(data.key); if (checked.valid) setData(d => ({ ...d, key: checked.normalized })); }} style={{ background: "none", border: "none", outline: "none", color: keyValidation.valid ? "#fff" : "#fca5a5", fontSize: 16, fontWeight: 500, width: "100%", marginTop: 2 }} /> : <div style={{ fontSize: 16, fontWeight: 500, color: "#fff", marginTop: 2 }}>{data.key || "—"}</div>}
              {keyValidation.valid === false && <div style={{ color: "#f87171", fontSize: 9, lineHeight: 1.4, marginTop: 5 }}>{keyValidation.reason}</div>}
              {keyValidation.valid && (isEdit || isBulk) && <div style={{ color: "#4d4d4d", fontSize: 9, marginTop: 5 }}>Major: C, C#, Cb · Minor: cm, c#m, cbm</div>}
            </div>
          </div>

          {!isBulk && reviewInfo && platform.capabilities.reviewBeatCloudCommit && (
            <div style={{ marginTop: 10, background: "#161616", borderRadius: 8, padding: "14px", border: "1px solid #1e1e1e" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}><div style={{ fontSize: 12, color: "#aaa", letterSpacing: 1, fontWeight: 600 }}>FILES</div><span style={{ fontSize: 10, color: "#4ade80" }}>GALER CLOUD</span></div>
              {(["MASTER", "WAV", "PROJECT"] as PlatformImportSlotKind[]).map(kind => {
                const filename = reviewSlotNames[kind];
                const required = kind === "MASTER";
                return <div key={kind} style={{ padding: "7px 0", borderTop: "1px solid #222", display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ width: 62, fontSize: 10, color: kind === "MASTER" ? "#60a5fa" : kind === "WAV" ? "#34d399" : "#c084fc", fontWeight: 700 }}>{kind}</span>
                  <span title={filename} style={{ flex: 1, minWidth: 0, color: filename ? "#aaa" : required ? "#f87171" : "#555", fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{filename || (required ? "Required MP3" : "Optional")}</span>
                  <button disabled={saving} onClick={() => void handleReviewSlotPick(kind)} style={{ padding: "4px 8px", background: "#1a1a1a", border: "1px solid #303030", borderRadius: 5, color: "#bbb", fontSize: 9, cursor: saving ? "default" : "pointer" }}>{filename ? "Replace" : `+ ${kind}`}</button>
                </div>;
              })}
              <div style={{ marginTop: 9, color: "#777", fontSize: 9, lineHeight: 1.55 }}>Each selected slot is stored as one Cloud file. Nothing is uploaded until Save.</div>
            </div>
          )}

          {!isBulk && !reviewInfo && platform.capabilities.browserCloudEditing && (
            <div style={{ marginTop: 10, background: "#161616", borderRadius: 8, padding: "14px", border: "1px solid #1e1e1e" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}><div style={{ fontSize: 12, color: "#aaa", letterSpacing: 1, fontWeight: 600 }}>FILES</div><span style={{ fontSize: 10, color: "#4ade80" }}>GALER CLOUD</span></div>
              {(["MASTER", "WAV", "PROJECT"] as PlatformBeatEditSlotKind[]).map(kind => {
                const queued = pendingWebEdit[kind];
                const current = kind === "MASTER" ? data.assets?.master : kind === "WAV" ? data.assets?.wav : data.assets?.project;
                const filename = queued?.name || current?.filename;
                return <div key={kind} style={{ padding: "7px 0", borderTop: "1px solid #222", display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ width: 62, fontSize: 10, color: kind === "MASTER" ? "#60a5fa" : kind === "WAV" ? "#34d399" : "#c084fc", fontWeight: 700 }}>{kind}</span>
                  <span title={filename || undefined} style={{ flex: 1, minWidth: 0, color: queued ? "#fb923c" : current ? "#aaa" : "#555", fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{queued ? `Pending: ${queued.name}` : filename || (kind === "MASTER" ? "Cloud MASTER" : "Not added")}</span>
                  <button disabled={saving} onClick={() => void handleWebEditFilePick(kind)} style={{ padding: "4px 8px", background: queued ? "#2a1a00" : "#1a1a1a", border: `1px solid ${queued ? "#4a2e00" : "#303030"}`, borderRadius: 5, color: queued ? "#fb923c" : "#bbb", fontSize: 9, cursor: saving ? "default" : "pointer" }}>{current || queued ? "Replace" : `+ ${kind}`}</button>
                </div>;
              })}
              <div style={{ marginTop: 9, color: "#777", fontSize: 9, lineHeight: 1.55 }}>Files stay pending until Save Changes. Metadata, artwork, and replacements are then published together.</div>
            </div>
          )}

          {error && <div style={{ marginTop: 12, padding: "10px 14px", background: "#3d0000", border: "1px solid #7f1d1d", borderRadius: 8, fontSize: 12, color: "#fca5a5", lineHeight: 1.5 }}>{sanitizeUserVisibleText(error)}</div>}
        </div>

        {(isEdit || isBulk) && <div style={{ padding: "14px 22px", borderTop: "1px solid #1a1a1a" }}>
          {(() => {
            const footerState = getReviewFooterState({
              mutationAllowed, saving, isBulk, bulkFieldCount: bulkFields.size, bulkTagsMode, tagsCount: data.tags.length,
              selectedBeatsCount: bulkCount, bpmValid: bpmValidation.valid, keyValid: keyValidation.valid,
              bulkHasBpm: bulkFields.has("bpm"), bulkHasKey: bulkFields.has("key"), bulkHasTags: bulkFields.has("tags"),
              reviewCurrent: reviewInfo?.current, reviewTotal: reviewInfo?.total, hasOnSaveAll: !!onSaveAll,
              pendingFileCount: Object.keys(pendingWebEdit).length,
            });
            const { disabled, label, canSaveAll } = footerState;
            return <div style={{ display: "flex", gap: canSaveAll ? 8 : 0 }}>
              <button onClick={() => void handleSave("next")} disabled={disabled} style={{ flex: 1, width: "100%", padding: "10px", background: disabled ? "#1e1e1e" : "#fff", border: "none", borderRadius: 8, color: disabled ? "#3a3a3a" : "#000", fontWeight: 500, fontSize: 14, cursor: disabled ? "default" : "pointer" }}>
                {saving && saveProgress ? `Saving ${Math.round((saveProgress.uploadedBytes / Math.max(1, saveProgress.totalBytes)) * 100)}%…` : label}
              </button>
              {canSaveAll && <button onClick={() => void handleSave("all")} disabled={disabled} style={{ flex: 1, padding: "10px", background: disabled ? "#1e1e1e" : "#171717", border: `1px solid ${disabled ? "#222" : "#353535"}`, borderRadius: 8, color: disabled ? "#3a3a3a" : "#e7e7e7", fontWeight: 500, fontSize: 14, cursor: disabled ? "default" : "pointer" }}>Save all</button>}
            </div>;
          })()}
        </div>}
      </div>

      {cropSrc && <ImageCropModal imageSrc={cropSrc} onCancel={() => setCropSrc(null)} onConfirm={(croppedDataUrl, crop) => {
        setData(d => ({ ...d, image_base64: croppedDataUrl, image_preview_base64: croppedDataUrl, image_crop: crop }));
        setCropSrc(null);
      }} />}
    </>
  );
}
