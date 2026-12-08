// The real BeatCard. Markup and classes are the design system's card (`.bg-card*`, src/design-system), so one set of
// rules styles the prototype and the product; here live the real behaviours: playback, warm-up, selection, drag and
// drop targets, upload / offline states, warnings and the card menus.
import "../design-system/tokens.css";
import "../design-system/system.css";
import "../features/design/shared/beatCard.css";
import { isBeatCloudUpdateBusy } from "../features/cloud/beatCloudUpdateBusy";
import { cardTags } from "../features/design/shared/beatCardTags";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReactDOM from "react-dom";
import type { Beat } from "../types";
import { Artwork } from "./ui";
import offlineAvailablePng from "../assets/offline/offline-available.png";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useTagColors } from "../lib/tagColors";
import { beatCardPlaybackBlocked } from "../features/components/componentLogic";
import { playTrace } from "../features/playback/playTrace";
import { COMING_SOON, SOON_NOTE } from "../features/library/shell/comingSoon";
import { Chip, Icon, Menu, Stars, shortKey, type IconName, type MenuItem } from "../design-system/components";

interface Props {
  beat: Beat;
  visible?: boolean;
  interactive?: boolean;
  playbackInteractive?: boolean;
  cloudUploadErrorDetail?: string;
  tagFrequency: ReadonlyMap<string, number>;
  showIncompleteWarnings: boolean;
  openableProject: boolean;
  playing: boolean;
  selected: boolean;
  selectedCount: number;
  selectMode: boolean;
  onPlay: (beat: Beat) => void;
  onWarm: (beat: Beat) => void;
  onDetail: (beat: Beat) => void;
  onEdit: (beat: Beat) => void;
  onDelete: (beat: Beat) => void;
  onAddToQueue: (beat: Beat) => void;
  /** Present only where publishing to YouTube is available: it adds the card menu entry. */
  onUpload?: (beat: Beat) => void;
  onUploadTelegram: (beat: Beat) => void;
  onDownloadTelegram: (beat: Beat) => void;
  onUploadProjectTelegram: (beat: Beat) => void;
  onOpenProject: (beat: Beat) => void;
  onUpdateProject: (beat: Beat) => void;
  onCloudFiles: (beat: Beat) => void;
  onBulkEdit: () => void;
  onBulkUpload?: () => void;
  onBulkDelete: () => void;
  onToggleSelect: (beat: Beat, e: React.MouseEvent) => void;
  animDelay?: number;
  dragEnabled: boolean;
  networkOnline: boolean;
  offlineBusy: boolean;
  canUseOfflinePackage: boolean;
  canUseLocalHelper: boolean;
  canInspectNativeProject: boolean;
  onToggleOffline: (beat: Beat) => void;
  onRetryUpload: (beat: Beat) => void;
}

/**
 * Features the approved design shows on the card that the product does not have yet: their menu entries appear switched
 * off with the "Coming soon" note. Folders, Quick Packs and bulk download share the Gallery's switches (comingSoon.tsx).
 * Visibility (private / shared / public) is switched here: it covers "Make public" and the dot beside the name, which
 * is left out until beats carry a visibility. To launch a feature: turn its switch off and give its entries a `run`.
 */
const VISIBILITY_COMING_SOON = true;

type MenuEntry =
  | { kind: "separator"; id: string }
  | { kind?: undefined; id: string; label: string; icon: IconName; danger?: boolean; soon?: boolean; run?: () => void };

const MENU_WIDTH = 240;
const menuHeight = (entries: readonly MenuEntry[]) => 16 + entries.reduce((sum, entry) => sum + (entry.kind === "separator" ? 9 : 44), 0);

/** The system's Menu at a point of the screen. It closes on a choice, a click or right click elsewhere, Escape, or when another card opens its menu. */
function CardMenu({ x, y, label, entries, onClose }: { x: number; y: number; label: string; entries: readonly MenuEntry[]; onClose: () => void }) {
  const host = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const close = () => onClose();
    const keydown = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    // Fired by any card right before it opens ITS menu: only one card menu is ever open.
    window.addEventListener("beatcard:close-menus", close);
    // The click that opened the menu must not close it; a menu closed before that never starts listening.
    const listen = window.setTimeout(() => window.addEventListener("click", close), 10);
    // Capture, so this menu closes before another card opens its own.
    window.addEventListener("contextmenu", close, true);
    window.addEventListener("keydown", keydown);
    return () => {
      window.clearTimeout(listen);
      window.removeEventListener("beatcard:close-menus", close);
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", close, true);
      window.removeEventListener("keydown", keydown);
    };
  }, [onClose]);
  // The system's Menu has no "off" item yet: the entries that are coming soon are marked here, on its own buttons.
  useLayoutEffect(() => {
    const nodes = host.current?.querySelectorAll<HTMLElement>(".bg-menu > *");
    entries.forEach((entry, index) => { if (entry.kind !== "separator" && entry.soon) nodes?.[index]?.setAttribute("aria-disabled", "true"); });
  }, [entries]);

  const items: MenuItem[] = entries.map((entry) => entry.kind === "separator" ? entry
    : { id: entry.id, label: entry.label, icon: entry.icon, danger: entry.danger, trail: entry.soon ? <span className="bgs-soon-note">{SOON_NOTE}</span> : undefined });
  const pick = (id: string) => {
    const entry = entries.find((candidate) => candidate.id === id);
    if (!entry || entry.kind === "separator" || entry.soon || !entry.run) return;
    entry.run();
    onClose();
  };
  const left = Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - menuHeight(entries) - 8));
  return ReactDOM.createPortal(
    <div ref={host} className="bg-root bg-card-menu" style={{ left, top }} onClick={e => e.stopPropagation()}>
      <Menu pop label={label} items={items} onPick={pick} />
    </div>,
    document.body,
  );
}

export default function BeatCard({
  beat, visible = true, interactive = true, playbackInteractive = interactive, cloudUploadErrorDetail, openableProject = false, playing, selected, selectedCount, selectMode,
  onPlay, onWarm, onDetail, onEdit, onDelete, onAddToQueue, onUpload, onOpenProject, onCloudFiles,
  onBulkEdit, onBulkUpload, onBulkDelete, onToggleSelect,
  dragEnabled, networkOnline, offlineBusy, canUseOfflinePackage, canUseLocalHelper, canInspectNativeProject, onToggleOffline, onRetryUpload
}: Props) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const [imageDragOver, setImageDragOver] = useState(false);
  const [folderUpdateDragOver, setFolderUpdateDragOver] = useState(false);
  const [uploadErrorOpen, setUploadErrorOpen] = useState(false);
  const [hasEnteredViewport, setHasEnteredViewport] = useState(false);
  // Una tarjeta que se monta con el beat ya «ocupado» (p. ej. importación en segundo plano tras «Save and finish») nace con el overlay de carga.
  const [slotUpdating, setSlotUpdating] = useState(() => isBeatCloudUpdateBusy(beat.id));
  const [slotUpdateComplete, setSlotUpdateComplete] = useState(false);
  const slotUpdateCompleteTimerRef = useRef<number | null>(null);
  const dotsRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onBeatUpdateDrag = (event: Event) => {
      const detail = (event as CustomEvent<{ beatId: string | null; active: boolean }>).detail;
      setFolderUpdateDragOver(Boolean(detail?.active && detail?.beatId === beat.id));
    };
    window.addEventListener("beatgaler:beat-update-drag", onBeatUpdateDrag);
    return () => window.removeEventListener("beatgaler:beat-update-drag", onBeatUpdateDrag);
  }, [beat.id]);

  useEffect(() => {
    const handleNativeArtworkDrag = (event: Event) => {
      const detail = (event as CustomEvent<{ beatId: string | null; active: boolean }>).detail;
      setImageDragOver(Boolean(detail?.active && detail?.beatId === beat.id));
    };
    window.addEventListener("beatgaler:artwork-drag", handleNativeArtworkDrag);
    return () => window.removeEventListener("beatgaler:artwork-drag", handleNativeArtworkDrag);
  }, [beat.id]);

  useEffect(() => {
    const onBusy = (event: Event) => {
      const detail = (event as CustomEvent<{ beatId?: string; active?: boolean; success?: boolean }>).detail;
      if (detail?.beatId !== beat.id) return;

      if (detail.active) {
        if (slotUpdateCompleteTimerRef.current) window.clearTimeout(slotUpdateCompleteTimerRef.current);
        slotUpdateCompleteTimerRef.current = null;
        setSlotUpdateComplete(false);
        setSlotUpdating(true);
        return;
      }

      setSlotUpdating(false);
      if (detail.success) {
        setSlotUpdateComplete(true);
        if (slotUpdateCompleteTimerRef.current) window.clearTimeout(slotUpdateCompleteTimerRef.current);
        slotUpdateCompleteTimerRef.current = window.setTimeout(() => {
          slotUpdateCompleteTimerRef.current = null;
          setSlotUpdateComplete(false);
        }, 1050);
      }
    };
    window.addEventListener("beatgaler:beat-cloud-busy", onBusy);
    return () => {
      window.removeEventListener("beatgaler:beat-cloud-busy", onBusy);
      if (slotUpdateCompleteTimerRef.current) window.clearTimeout(slotUpdateCompleteTimerRef.current);
    };
  }, [beat.id]);

  const tagColors = useTagColors();

  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: beat.id, disabled: !dragEnabled || !visible || !interactive });

  const cookingNodeRef = useRef<HTMLDivElement | null>(null);
  const cookingRequestedRef = useRef<string | null>(null);
  const setCardNodeRef = useCallback((node: HTMLDivElement | null) => {
    cookingNodeRef.current = node;
    setNodeRef(node);
  }, [setNodeRef]);

  useEffect(() => {
    const node = cookingNodeRef.current;
    if (!visible || !playbackInteractive || !node || hasEnteredViewport) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some(entry => entry.isIntersecting && entry.intersectionRatio > 0)) return;
      setHasEnteredViewport(true);
      observer.disconnect();
    }, { threshold: 0.01 });
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible, playbackInteractive, hasEnteredViewport]);

  useEffect(() => {
    if (!visible || !playbackInteractive || !hasEnteredViewport || !beat.telegram_file_id) return;
    const fileId = beat.telegram_file_id;
    if (cookingRequestedRef.current === fileId) return;
    cookingRequestedRef.current = fileId;
    onWarm(beat);
  }, [visible, playbackInteractive, hasEnteredViewport, beat.id, beat.telegram_file_id, onWarm]);

  const cloudUploading = beat.cloud_status === "UPLOADING";
  const playbackPreparing = beat.cloud_status === "PLAYBACK_PREPARING";
  const cloudUploadComplete = beat.cloud_status === "UPLOAD_COMPLETE";
  const visualUploadComplete = cloudUploadComplete || slotUpdateComplete;
  const cloudUploadError = beat.cloud_status === "ERROR";
  const playbackBlocked = beatCardPlaybackBlocked(beat, slotUpdating);
  const cloudBusy = cloudUploading || playbackPreparing || slotUpdating;
  const working = cloudBusy || offlineBusy;

  // Tag colours are stored by normalised name; the card shows its tags in a display-only alphabetical order.
  const displayColors = useMemo(() => {
    const colors: Record<string, string> = {};
    for (const tag of beat.tags) { const color = tagColors[tag.trim().toLowerCase()]; if (color) colors[tag] = color; }
    return colors;
  }, [beat.tags, tagColors]);
  const tags = useMemo(() => cardTags(beat.tags, displayColors), [beat.tags, displayColors]);
  const sortableTransform = CSS.Transform.toString(transform);

  useEffect(() => {
    if (!isDragging) return;
    const root = document.documentElement;
    const prev = root.style.cursor;
    root.style.cursor = "grabbing";
    return () => {
      root.style.cursor = prev;
    };
  }, [isDragging]);

  const openMenu = (e: React.MouseEvent) => {
    e.stopPropagation();
    window.dispatchEvent(new Event("beatcard:close-menus"));
    const rect = dotsRef.current?.getBoundingClientRect();
    if (!rect) return;
    setMenu({ x: rect.left, y: rect.bottom + 6 });
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    if (!interactive) return;
    if (selectMode) {
      // Only open the bulk menu when right-clicking one of multiple selected cards.
      if (!selected || selectedCount <= 1) return;
    }
    e.preventDefault();
    e.stopPropagation();
    window.dispatchEvent(new Event("beatcard:close-menus"));
    setMenu({ x: e.clientX, y: e.clientY });
  };

  const bulkMenu = selectMode && selected && selectedCount > 1;
  const menuEntries: MenuEntry[] = !menu ? [] : bulkMenu ? [
    { id: "folder", label: "Add to folder", icon: "folder", soon: COMING_SOON.folders },
    { id: "pack", label: "Quick Pack", icon: "pack", soon: COMING_SOON.quickPacks },
    { id: "edit", label: "Edit all", icon: "edit", run: onBulkEdit },
    ...(onBulkUpload ? [{ id: "youtube", label: "Upload to YouTube", icon: "youtube", run: onBulkUpload } as const] : []),
    { id: "download", label: "Download", icon: "download", soon: COMING_SOON.bulkDownload },
    { kind: "separator", id: "s" },
    { id: "remove", label: "Remove all", icon: "trash", danger: true, run: onBulkDelete },
  ] : [
    { id: "detail", label: "View detail", icon: "grid", run: () => onDetail(beat) },
    { id: "pack", label: "Quick Pack", icon: "pack", soon: COMING_SOON.quickPacks },
    { id: "folder", label: "Add to folder", icon: "folder", soon: COMING_SOON.folders },
    { id: "public", label: "Make public", icon: "globe", soon: VISIBILITY_COMING_SOON },
    ...(canUseLocalHelper && cloudUploadError && networkOnline ? [{ id: "retry", label: "Retry upload", icon: "out", run: () => onRetryUpload(beat) } as const] : []),
    ...(onUpload ? [{ id: "youtube", label: "Upload to YouTube", icon: "youtube", run: () => onUpload(beat) } as const] : []),
    ...(canInspectNativeProject && openableProject ? [{ id: "project", label: "Open project", icon: "folder", run: () => onOpenProject(beat) } as const] : []),
    { id: "download", label: "Download", icon: "download", run: () => onCloudFiles(beat) },
    ...(canUseOfflinePackage && (beat.offline_available || networkOnline) && !offlineBusy
      ? [{ id: "offline", label: beat.offline_available ? "Remove offline download" : "Make available offline", icon: "down", run: () => onToggleOffline(beat) } as const]
      : []),
    { id: "edit", label: "Edit metadata", icon: "edit", run: () => onEdit(beat) },
    { id: "queue", label: "Add to queue", icon: "plus", run: () => onAddToQueue(beat) },
    { kind: "separator", id: "s" },
    { id: "remove", label: "Remove from library", icon: "trash", danger: true, run: () => onDelete(beat) },
  ];

  return (
    <div
      ref={setCardNodeRef}
      className="bg-root bg-card"
      data-beat-slot-id={beat.id}
      data-beat-card-id={visible ? beat.id : undefined}
      data-playing={playing ? "" : undefined}
      data-selectable={selectMode ? "" : undefined}
      data-selected={selectMode && selected ? "" : undefined}
      data-busy={working || visualUploadComplete ? "" : undefined}
      data-drop={imageDragOver ? "image" : folderUpdateDragOver ? "audio" : undefined}
      data-dragging={isDragging ? "" : undefined}
      // Raise the whole card while the diagnostic is open so neighbouring covers never paint over it.
      data-raised={uploadErrorOpen ? "" : undefined}
      onClick={e => { if (interactive && selectMode) onToggleSelect(beat, e); }}
      onContextMenu={handleContextMenu}
      style={{
        visibility: visible ? "visible" : "hidden",
        pointerEvents: visible ? "auto" : "none",
        transform: sortableTransform ?? undefined,
        transition: transition ?? undefined,
      }}
    >
      {/* Cover: plays the beat; in select mode it is the selection control (the system draws the circle). */}
      <button
        type="button"
        className="bg-card-cover"
        data-beat-artwork-id={beat.id}
        ref={setActivatorNodeRef}
        {...(dragEnabled && interactive ? attributes : {})}
        {...(dragEnabled && interactive ? listeners : {})}
        data-grab={dragEnabled && interactive && !selectMode ? "" : undefined}
        role={selectMode ? "checkbox" : undefined}
        aria-checked={selectMode ? selected : undefined}
        aria-label={selectMode ? `Select ${beat.name}` : `${playing ? "Pause" : "Play"} ${beat.name}`}
        aria-disabled={selectMode ? !interactive : playbackBlocked || !playbackInteractive}
        onClick={e => {
          if (isDragging) { e.preventDefault(); return; }
          if (selectMode) {
            if (!interactive) return;
            e.stopPropagation(); onToggleSelect(beat, e); return;
          }
          e.stopPropagation();
          playTrace("CARD_PLAY_CLICK", {
            beat_id: beat.id,
            playback_interactive: playbackInteractive,
            playback_blocked: playbackBlocked,
            interactive,
            cloud_status: beat.cloud_status || null,
          });
          if (!playbackInteractive || playbackBlocked) {
            playTrace("CARD_PLAY_REJECTED", { beat_id: beat.id });
            return;
          }
          playTrace("CARD_PLAY_ACCEPTED", { beat_id: beat.id });
          onPlay(beat);
        }}
      >
        <Artwork beat={beat} size={150} gallery />
        <Icon name={playing ? "pause" : "play"} />
        {(working || visualUploadComplete) && (
          <span className="bg-card-busy" data-state={working ? "busy" : "done"}
            aria-label={offlineBusy ? "Downloading beat for Offline mode" : cloudBusy ? "Updating beat in Galer Cloud" : "Update complete"}>
            {visualUploadComplete && <i className="bg-card-busy-glow" />}
            {offlineBusy
              ? <img className="bg-card-busy-offline" src={offlineAvailablePng} alt="" aria-hidden="true" />
              : <i className="bg-card-busy-mark" data-done={visualUploadComplete ? "" : undefined} />}
          </span>
        )}
        {imageDragOver && <span className="bg-card-drop">Drop image</span>}
      </button>
      {beat.has_wav && !selectMode && <span className="bg-card-hq">HQ</span>}
      {beat.needs_resolution && !selectMode && (
        <button type="button" className="bg-card-flag" data-tone="conflict" title="Conflict — edit metadata" aria-label={`Resolve conflict in ${beat.name}`}
          onClick={e => { e.stopPropagation(); onEdit(beat); }}>?</button>
      )}
      {cloudUploadError && !selectMode && (
        <span className="bg-card-flag" data-tone="error" aria-label="Background upload failed"
          onMouseEnter={() => setUploadErrorOpen(true)} onMouseLeave={() => setUploadErrorOpen(false)}>
          !
          {uploadErrorOpen && (
            <span className="bg-card-tip">
              {cloudUploadErrorDetail || [
                "UPLOAD FAILED",
                "",
                "No detailed diagnostic was recorded for this failure.",
                "Retry the cloud upload from the beat menu. If it fails again, the next error should include the exact stage and raw error.",
              ].join("\n")}
            </span>
          )}
        </span>
      )}

      <div className="bg-card-name">
        <button type="button" className="bg-card-title bg-beat-detail" title={beat.name} onClick={e => { e.stopPropagation(); if (interactive) onDetail(beat); }}>{beat.name}</button>
        <button type="button" ref={node => { dotsRef.current = node; }} className="bg-card-more" aria-label={`More options for ${beat.name}`} disabled={!interactive} onClick={openMenu}>···</button>
      </div>
      <div className="bg-card-line">
        <Stars value={beat.rating} />
        <span className="bg-card-meta" title={`${beat.bpm} BPM · ${beat.key}`}>{beat.bpm || "—"} · {shortKey(beat.key) || "—"}</span>
      </div>
      <div className="bg-card-tags" data-beat-tag-trigger data-hidden-tags={JSON.stringify(tags.hidden)}
        data-hidden-colors={JSON.stringify(displayColors)} tabIndex={tags.hidden.length ? 0 : undefined}
        aria-label={tags.hidden.length ? `Additional tags: ${tags.hidden.join(", ")}` : undefined}>
        {tags.names.map(tag => <Chip small key={tag} color={displayColors[tag]}>{tag.toLowerCase()}</Chip>)}
        {tags.dots.map(color => <i className="bg-tagdot" key={color} style={{ background: color }} />)}
      </div>

      {menu && <CardMenu x={menu.x} y={menu.y} label={bulkMenu ? "Selected beats actions" : "Beat actions"} entries={menuEntries} onClose={closeMenu} />}
    </div>
  );
}
