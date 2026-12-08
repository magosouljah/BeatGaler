// Settings: the approved glass object over the Gallery, with its four places — Plan, Account, Preferences and Trash.
import { useEffect, useState } from "react";
import type { Beat } from "../types";
import "../design-system/tokens.css";
import "../design-system/system.css";
import "./settings-panel.css";
import { Button, Close, GlassObject, Icon, List, Overlay, Row, Segmented, Switch } from "../design-system/components";
import type { IconName } from "../design-system/components";
import { platform } from "../platform";
import type { PlatformPresetTrashItem as TemplateTrashItem, PlatformTrashItem as TrashItem } from "../platform/contracts";
import type { CatalogLocalCacheKind, CatalogLocalCacheUsage, CatalogLocalCaches } from "../features/library/catalog/catalogLocalCaches";
import type { PlansEntry } from "../features/billing/checkout";
import PlansView from "../features/billing/PlansView";
import type { Plans } from "../features/billing/usePlans";
import { useAppTheme } from "./appTheme";
import { AccountPane, useAccountSettings } from "./SettingsAccount";
import { COMING_SOON } from "../features/comingSoon";
import { FormStatus, Pane, PaneLabel, SoonControl } from "./settingsParts";

interface Props {
  currentFolder: string | null;
  showIncompleteWarnings: boolean;
  onIncompleteWarningsChanged: (enabled: boolean) => void;
  customCursorEnabled: boolean;
  onCustomCursorChanged: (enabled: boolean) => void;
  telegramConnected: boolean;
  networkOnline: boolean;
  telegramUsername: string | null;
  onDisconnectTelegram: () => Promise<void>;
  onClose: () => void;
  onFolderChanged: (folder: string) => void;
  onBeatRestored?: (beat: Beat) => void;
  /** Papelera propia de la composición (catálogo PostgreSQL). Sin ella se usa `platform.trash` (flujo anterior). */
  /** Oculta el ajuste «Custom cursor» (la Gallery PostgreSQL usa el cursor normal del navegador). */
  hideCustomCursor?: boolean;
  trashSource?: { listBeats(): Promise<import("../platform/contracts").PlatformTrashItem[]>; restoreBeat(id: string): Promise<Beat>; purgeBeats(): Promise<number> };
  /** Catálogo PostgreSQL (E80): copias locales de este dispositivo (metadatos de arranque, inicios de audio, portadas) con su uso y limpieza. */
  localCaches?: CatalogLocalCaches;
  /** Plan de la cuenta y catálogo de planes: una sola copia, la de quien abre Settings. */
  plans: Plans;
  /** Abre directamente la pantalla de planes y dice desde dónde (límite de beats, bloqueo de PROJECT, vuelta del pago…). */
  plansEntry?: PlansEntry;
  /** La papelera se vació: puede caber el beat que el límite rechazó. */
  onTrashEmptied?: () => void;
}

type Section = "plan" | "account" | "preferences" | "trash";
const SECTIONS: readonly [Section, string, IconName][] = [["plan", "Plan", "card"], ["account", "Account", "user"], ["preferences", "Preferences", "gear"], ["trash", "Trash", "trash"]];
const SETTINGS_PLANS_ENTRY: PlansEntry = { source: "settings" };
// Motivo por el que se abrieron los planes sin pedirlos.
const PLANS_REASON: Partial<Record<PlansEntry["source"], { heading: string; body: string }>> = {
  beat_limit: { heading: "You've reached your plan's beat limit", body: "Upgrade to keep adding beats." },
  project_locked: { heading: "PROJECT uploads aren't included in your plan", body: "Upgrade to store project files with your beats." },
  video_limit: { heading: "You've reached your plan's video limit", body: "Upgrade to publish more videos." },
};
const LOCAL_CACHE_COPY: Record<CatalogLocalCacheKind, { name: string; hint: string }> = {
  metadata: { name: "Gallery data", hint: "The first beats of your Gallery, so it opens instantly." },
  prefixes: { name: "Audio starts", hint: "The first seconds of each MP3, so playback starts instantly." },
  artwork: { name: "Original covers", hint: "Cover art already downloaded, so it is not downloaded again." },
};
const formatBytes = (bytes: number) => {
  if (bytes < 1024 * 1024) return `${Math.max(0, bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};
const DAY_MS = 86_400_000;
function deletedWhen(trashedAt: number): string {
  const days = Math.floor((Date.now() - trashedAt) / DAY_MS);
  return days <= 0 ? "Deleted today" : days === 1 ? "Deleted yesterday" : `Deleted ${days} days ago`;
}

export default function SettingsPanel(props: Props) {
  const { showIncompleteWarnings, onIncompleteWarningsChanged, customCursorEnabled, onCustomCursorChanged, onDisconnectTelegram, onClose, onBeatRestored, plans } = props;
  const plansEntry = props.plansEntry ?? SETTINGS_PLANS_ENTRY;
  const [active, setActive] = useState<Section>(props.plansEntry ? "plan" : "account");
  const [theme, setTheme] = useAppTheme();
  const account = useAccountSettings();
  const [preferenceBusy, setPreferenceBusy] = useState(false);
  const [trashItems, setTrashItems] = useState<TrashItem[]>([]);
  const [loadingTrash, setLoadingTrash] = useState(true);
  const [restoringIds, setRestoringIds] = useState<Set<string>>(() => new Set());
  const [trashError, setTrashError] = useState<string | null>(null);
  const [trashMessage, setTrashMessage] = useState<string | null>(null);
  const [purging, setPurging] = useState(false);
  const [presetTrashItems, setPresetTrashItems] = useState<TemplateTrashItem[]>([]);
  const [loadingPresetTrash, setLoadingPresetTrash] = useState(true);
  const [restoringPresetId, setRestoringPresetId] = useState<string | null>(null);
  const [purgingPresets, setPurgingPresets] = useState(false);
  const [localUsage, setLocalUsage] = useState<CatalogLocalCacheUsage[] | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const sections = SECTIONS.filter(([id]) => id !== "trash" || platform.capabilities.trashLifecycle);

  useEffect(() => {
    let mounted = true;
    void plans.refreshCurrent();
    void plans.refreshCatalog();
    void plans.refreshPortal();
    if (platform.capabilities.trashLifecycle) {
      (props.trashSource ?? platform.trash).listBeats().then(items => { if (mounted) setTrashItems(items); })
        .catch(console.error).finally(() => { if (mounted) setLoadingTrash(false); });
      if (platform.capabilities.localHelper) {
        platform.trash.listPresets().then(items => { if (mounted) setPresetTrashItems(items); })
          .catch(console.error).finally(() => { if (mounted) setLoadingPresetTrash(false); });
      } else {
        setLoadingPresetTrash(false);
      }
    } else {
      setLoadingTrash(false);
      setLoadingPresetTrash(false);
    }
    if (props.localCaches) props.localCaches.usage().then(u => { if (mounted) setLocalUsage(u); }).catch(() => { if (mounted) setLocalUsage([]); });
    return () => { mounted = false; };
  }, []);

  const toggleIncomplete = async () => {
    if (preferenceBusy) return;
    const next = !showIncompleteWarnings; setPreferenceBusy(true);
    try { await platform.preferences.setIncompleteWarnings(next); onIncompleteWarningsChanged(next); }
    finally { setPreferenceBusy(false); }
  };
  const toggleCursor = async () => {
    if (preferenceBusy) return;
    const next = !customCursorEnabled; setPreferenceBusy(true);
    try { await platform.preferences.setCustomCursor(next); onCustomCursorChanged(next); }
    finally { setPreferenceBusy(false); }
  };

  // Copias locales del catálogo: limpiar solo libera espacio en este dispositivo (nunca toca PostgreSQL ni Telegram).
  const clearLocal = async (kind: CatalogLocalCacheKind | "all") => {
    if (!props.localCaches) return;
    setLocalBusy(true);
    try { setLocalUsage(await props.localCaches.clear(kind)); } catch { /* el uso se vuelve a leer al reabrir Settings */ }
    finally { setLocalBusy(false); }
  };

  const restore = (item: TrashItem) => {
    // Only this row becomes busy; the other rows stay usable while the restore runs. A second click on it is ignored.
    if (restoringIds.has(item.id)) return;
    setRestoringIds(current => new Set(current).add(item.id));
    setTrashError(null);
    void (props.trashSource ?? platform.trash).restoreBeat(item.id)
      .then(beat => {
        setTrashItems(items => items.filter(x => x.id !== item.id));
        onBeatRestored?.(beat);
      })
      .catch((e: any) => { setTrashError(String(e?.message || e)); })
      .finally(() => {
        setRestoringIds(current => { const next = new Set(current); next.delete(item.id); return next; });
      });
  };

  const emptyTrash = () => {
    if (!props.networkOnline) {
      setTrashMessage(null);
      setTrashError("Connect to the internet before permanently emptying beat Trash.");
      return;
    }
    if (!trashItems.length) return;
    const requested = trashItems.length;
    const cloudPurge = trashItems.some(item => item.is_cloud);

    // Cloud Trash remains visible until the server verifies every asset delete.
    if (!cloudPurge) setTrashItems([]);
    setPurging(true);
    setTrashError(null);
    setTrashMessage(`Deleting ${requested} beat${requested === 1 ? "" : "s"} in background…`);

    void (async () => {
      try {
        const purged = await (props.trashSource ?? platform.trash).purgeBeats();
        const remaining = await (props.trashSource ?? platform.trash).listBeats();
        setTrashItems(remaining);
        if (remaining.length > 0) {
          setTrashError(`${remaining.length} item(s) remain in Trash. The deletion can be retried.`);
          setTrashMessage(null);
        } else {
          setTrashMessage(`${purged || requested} beat${(purged || requested) === 1 ? "" : "s"} ${cloudPurge ? "permanently deleted" : "queued for permanent deletion"}.`);
          window.setTimeout(() => setTrashMessage(null), 3500);
          props.onTrashEmptied?.();
        }
      } catch (e: any) {
        // If the request never reached/committed at the backend, restore the real
        // local Trash instead of pretending deletion succeeded.
        setTrashError(String(e?.message || e));
        setTrashMessage(null);
        try { setTrashItems(await (props.trashSource ?? platform.trash).listBeats()); } catch {}
      } finally {
        setPurging(false);
      }
    })();
  };
  const emptyPresetTrash = async () => {
    if (!presetTrashItems.length || !confirm(`Delete ${presetTrashItems.length} preset(s) permanently? This can't be undone.`)) return;
    setPurgingPresets(true); try { await platform.trash.purgePresets(); setPresetTrashItems([]); } finally { setPurgingPresets(false); }
  };
  const restorePreset = async (id: string) => {
    setRestoringPresetId(id);
    try { await platform.trash.restorePreset(id); setPresetTrashItems(items => items.filter(item => item.id !== id)); } finally { setRestoringPresetId(null); }
  };

  const reason = PLANS_REASON[plansEntry.source];
  const localTotal = (localUsage ?? []).reduce((n, u) => n + u.bytes, 0);

  return (
    <div className="bg-root bgst">
      <Overlay onClose={onClose}>
        <GlassObject size="large" labelledBy="bgst-settings-title" onClose={onClose}>
          <div className="bgst-settings" data-settings={active}>
            <nav aria-label="Settings">
              <h3 id="bgst-settings-title">Settings</h3>
              {sections.map(([id, label, icon]) => <button type="button" key={id} aria-current={active === id ? "true" : undefined} onClick={() => setActive(id)}><Icon name={icon} />{label}</button>)}
              {/* Los textos legales viven solo en /privacy y /terms; se abren aparte para no cerrar la Gallery ni cortar la reproducción. */}
              <p>
                {([["/privacy", "Privacy Policy"], ["/terms", "Terms of Service"]] as const).map(([href, label]) => <a key={href} href={href} target="_blank" rel="noreferrer">{label}</a>)}
                <span>BeatGaler 0.9.0-beta.1</span>
              </p>
            </nav>

            {active === "plan" && <PlansView plans={plans} entry={plansEntry} reason={reason && <div className="bgst-reason" data-plans-reason={plansEntry.source}>
              <b>{reason.heading}</b>
              <span>{reason.body}</span>
              {plansEntry.source === "beat_limit" && trashItems.length > 0 && <div>
                <span>Or free up space: the {trashItems.length} beat{trashItems.length === 1 ? "" : "s"} in your Trash still count{trashItems.length === 1 ? "s" : ""} toward the limit.</span>
                <Button size={36} variant="danger" disabled={purging || !props.networkOnline} onClick={() => void emptyTrash()}>{purging ? "Emptying…" : "Empty trash"}</Button>
              </div>}
              {plansEntry.source === "beat_limit" && <FormStatus error={trashError} />}
            </div>} />}

            {active === "account" && <AccountPane model={account} plans={plans} onViewPlans={() => setActive("plan")} onLogOut={() => void onDisconnectTelegram()} />}

            {active === "preferences" && <Pane title="Preferences">
              <List>
                <Row hover={false} title="Appearance" end={<Segmented size={36} label="Appearance" options={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} value={theme} onChange={setTheme} />} />
                <Row hover={false} title="Incomplete file warnings" note="Warn when samples or a project file is missing"
                  end={<Switch label="Incomplete file warnings" checked={showIncompleteWarnings} onChange={() => void toggleIncomplete()} />} />
                {!props.hideCustomCursor && <Row hover={false} title="Custom cursor" note="Use the BeatGaler custom pointer"
                  end={<Switch label="Custom cursor" checked={customCursorEnabled} onChange={() => void toggleCursor()} />} />}
              </List>
              {props.localCaches && <List>
                <div data-settings-local-storage="">
                  <Row hover={false} title="Storage on this device"
                    note={<>{localUsage ? `${formatBytes(localTotal)} kept here so the Gallery opens and plays faster. ` : "Used: … "}Clearing only frees space on this device: your beats and files in Galer Cloud are not affected. Older copies are removed automatically when a limit is reached.</>}
                    end={<Button size={36} disabled={localBusy || !localUsage || localTotal === 0} onClick={() => void clearLocal("all")}>Clear all</Button>} />
                  {(localUsage ?? []).filter(u => u.available).map(u => <div key={u.kind} data-local-cache={u.kind}>
                    <Row hover={false} title={LOCAL_CACHE_COPY[u.kind].name} note={LOCAL_CACHE_COPY[u.kind].hint}
                      meta={<span data-local-cache-used={u.bytes}>{formatBytes(u.bytes)}{u.limitBytes ? ` of ${formatBytes(u.limitBytes)}` : ""}</span>}
                      end={<Button size={36} disabled={localBusy || u.bytes === 0} onClick={() => void clearLocal(u.kind)}>Clear</Button>} />
                  </div>)}
                </div>
              </List>}
            </Pane>}

            {active === "trash" && platform.capabilities.trashLifecycle && <Pane title="Trash"
              action={trashItems.length > 0 && <Button size={36} variant="danger" disabled={purging || !props.networkOnline} title={!props.networkOnline ? "Internet connection required" : undefined} onClick={() => void emptyTrash()}>{purging ? "Emptying…" : "Empty Trash"}</Button>}>
              <List>
                {trashItems.map(item => <div key={item.id} data-trash-item-id={item.id} data-trash-beat-name={item.beat_name || "Untitled beat"}>
                  <Row title={item.beat_name || "Untitled beat"} note={deletedWhen(item.trashed_at)} end={<>
                    <Button size={36} disabled={restoringIds.has(item.id)} onClick={() => restore(item)}>{restoringIds.has(item.id) ? "Restoring…" : "Restore"}</Button>
                    {/* Deleting one beat forever: today only the whole Trash can be emptied. */}
                    {COMING_SOON.trashDeleteOne && <SoonControl className="bgst-row-soon"><Close variant="bare" size={36} label="Delete forever" disabled /></SoonControl>}
                  </>} />
                </div>)}
                {trashItems.length === 0 && <Row hover={false} title={loadingTrash ? "Loading…" : "Trash is empty"} note={loadingTrash ? undefined : "Deleted beats stay here until you empty the Trash"} />}
              </List>
              {trashMessage && <FormStatus message={trashMessage} />}
              <FormStatus error={trashError} />
              {/* Presets live on the local helper; a platform without it (the Web) has none. */}
              {platform.capabilities.localHelper && <>
                <PaneLabel>Presets</PaneLabel>
                <List>
                  {presetTrashItems.map(item => <Row key={item.id} title={item.preset_name} note={deletedWhen(item.trashed_at)}
                    end={<Button size={36} disabled={restoringPresetId === item.id} onClick={() => void restorePreset(item.id)}>Restore</Button>} />)}
                  {presetTrashItems.length === 0 && <Row hover={false} title={loadingPresetTrash ? "Loading…" : "Preset trash is empty"} />}
                </List>
                {presetTrashItems.length > 0 && <div className="bgst-foot"><Button size={36} variant="danger" disabled={purgingPresets} onClick={() => void emptyPresetTrash()}>{purgingPresets ? "Emptying…" : "Empty preset trash"}</Button></div>}
              </>}
            </Pane>}
          </div>
        </GlassObject>
      </Overlay>
    </div>
  );
}
