import { useCallback, useRef, useState } from "react";
import downloadCompleteWav from "../../assets/status/download-complete.wav";
import type { Beat } from "../../types";
import { appAlert } from "../../lib/dialog";
import { sanitizeUserVisibleText } from "../../lib/userVisibleError";
import { platform } from "../../platform";
import type { BeatDownloadKind } from "./components/CloudFilesModal";

export type DownloadConnectionState = "checking" | "online" | "poor" | "offline";

export type CloudDownloadNotice = {
  taskId: string;
  kind: BeatDownloadKind;
  beatName: string;
  status: "downloading" | "completed";
};

type TrackedDownload = {
  beatId: string;
  beatName: string;
  kind: BeatDownloadKind;
};

type Params = {
  connectionState: DownloadConnectionState;
};

function runtimeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useBeatDownloads({ connectionState }: Params) {
  const [cloudFilesBeat, setCloudFilesBeat] = useState<Beat | null>(null);
  const cloudFilesBeatRef = useRef<Beat | null>(null);
  const [cloudFilesBusyId, setCloudFilesBusyId] = useState<string | null>(null);
  const [cloudFilesDownloadedIds, setCloudFilesDownloadedIds] = useState<Set<string>>(new Set());
  const [cloudFilesDownloadError, setCloudFilesDownloadError] = useState<string | null>(null);
  const [cloudDownloadNotice, setCloudDownloadNotice] = useState<CloudDownloadNotice | null>(null);
  const trackedDownloadsRef = useRef<Map<string, TrackedDownload>>(new Map());

  const closeCloudFiles = useCallback(() => {
    cloudFilesBeatRef.current = null;
    setCloudFilesBeat(null);
  }, []);

  const dismissDownloadError = useCallback(() => setCloudFilesDownloadError(null), []);

  const handleCloudFiles = useCallback(async (beat: Beat) => {
    if (connectionState !== "online" && !beat.offline_available) {
      await appAlert({
        title: "Files unavailable offline",
        message: "This beat was not made Available Offline. Reconnect to download its cloud files.",
      });
      return;
    }
    try {
      cloudFilesBeatRef.current = beat;
      setCloudFilesDownloadedIds(new Set());
      setCloudFilesDownloadError(null);
      setCloudFilesBeat(beat);
    } catch (error) {
      await appAlert({ title: "Cloud files", message: String(error), danger: true });
    }
  }, [connectionState]);

  const completeTrackedDownload = useCallback((taskId: string) => {
    const tracked = trackedDownloadsRef.current.get(taskId);
    if (!tracked) return;
    trackedDownloadsRef.current.delete(taskId);

    setCloudFilesBusyId(current => current === tracked.kind ? null : current);
    setCloudFilesDownloadedIds(previous => {
      // A task may finish after its modal was closed or another beat was opened.
      // Never mark a different beat's row as downloaded.
      if (cloudFilesBeatRef.current?.id !== tracked.beatId) return previous;
      const next = new Set(previous);
      next.add(tracked.kind);
      return next;
    });

    try {
      const audio = new Audio(downloadCompleteWav);
      audio.volume = 0.68;
      void audio.play().catch(() => {});
    } catch {}

    setCloudDownloadNotice({
      taskId,
      kind: tracked.kind,
      beatName: tracked.beatName,
      status: "completed",
    });
    window.setTimeout(() => {
      setCloudDownloadNotice(current =>
        current?.taskId === taskId && current.status === "completed" ? null : current
      );
    }, 1000);
  }, []);

  const failTrackedDownload = useCallback((taskId: string, error: unknown) => {
    const tracked = trackedDownloadsRef.current.get(taskId);
    if (!tracked) return;
    trackedDownloadsRef.current.delete(taskId);
    const message = sanitizeUserVisibleText(runtimeErrorMessage(error), "Download failed.");
    setCloudFilesBusyId(current => current === tracked.kind ? null : current);
    setCloudDownloadNotice(current => current?.taskId === taskId ? null : current);
    setCloudFilesDownloadError(message);
  }, []);

  const cancelTrackedDownloadUi = useCallback((taskId: string) => {
    const tracked = trackedDownloadsRef.current.get(taskId);
    if (!tracked) return;
    trackedDownloadsRef.current.delete(taskId);
    setCloudFilesBusyId(current => current === tracked.kind ? null : current);
    setCloudDownloadNotice(current => current?.taskId === taskId ? null : current);
  }, []);

  const handleGetCloudFile = useCallback(async (kind: BeatDownloadKind) => {
    const beat = cloudFilesBeatRef.current;
    if (!beat || cloudFilesBusyId) return;
    setCloudFilesDownloadError(null);

    try {
      const task = platform.downloads.start(beat, kind);
      trackedDownloadsRef.current.set(task.id, {
        beatId: beat.id,
        beatName: beat.name || "Beat",
        kind,
      });
      setCloudFilesBusyId(kind);
      setCloudDownloadNotice({ taskId: task.id, kind, beatName: beat.name || "Beat", status: "downloading" });
      void task.completed.then(result => {
        if (result.cancelled) cancelTrackedDownloadUi(task.id);
        else completeTrackedDownload(task.id);
      }).catch(error => failTrackedDownload(task.id, error));
    } catch (error) {
      setCloudFilesBusyId(null);
      setCloudDownloadNotice(null);
      setCloudFilesDownloadError(sanitizeUserVisibleText(runtimeErrorMessage(error), "Cloud operation failed."));
    }
  }, [cancelTrackedDownloadUi, cloudFilesBusyId, completeTrackedDownload, failTrackedDownload]);

  return {
    cloudFilesBeat,
    cloudFilesBusyId,
    cloudFilesDownloadedIds,
    cloudFilesDownloadError,
    cloudDownloadNotice,
    handleCloudFiles,
    handleGetCloudFile,
    closeCloudFiles,
    dismissDownloadError,
  };
}
