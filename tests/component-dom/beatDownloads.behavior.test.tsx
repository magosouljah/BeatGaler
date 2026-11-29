// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";

const start = vi.hoisted(() => vi.fn());
const listCloudFilesForBeat = vi.hoisted(() => vi.fn(async () => []));

vi.mock("../../src/platform", () => ({
  platform: { kind: "web", downloads: { start } },
}));
vi.mock("../../src/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/tauri")>()),
  listCloudFilesForBeat,
}));

import { useBeatDownloads } from "../../src/features/downloads/useBeatDownloads";
import CloudFilesModal from "../../src/features/downloads/components/CloudFilesModal";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function beat(overrides: Partial<Beat> = {}): Beat {
  return {
    id: "b1", name: "Beat One", bpm: "120", key: "Cm", tags: [], rating: 1,
    folder_path: "", mp3_path: "", wav_path: null, playback_path: "",
    assets: { master: null, wav: null, artwork: null, project: null, samples: null, stems: null, loop: null },
    ...overrides,
  } as Beat;
}

type Api = ReturnType<typeof useBeatDownloads>;
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let api!: Api;

function Harness() {
  api = useBeatDownloads({
    connectionState: "online",
    beatRuntimeStatesRef: { current: {} },
    transitionRuntime: vi.fn(),
  } as never);
  return null;
}

async function mountHook() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<Harness />); });
}

function deferredTask(id: string) {
  let finish!: (result: { cancelled: boolean }) => void;
  const completed = new Promise<{ cancelled: boolean }>(resolve => { finish = resolve; });
  return { task: { id, completed }, finish };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  start.mockReset();
  listCloudFilesForBeat.mockClear();
});

describe("Web beat downloads (hook + modal)", () => {
  it("starts a Web export through the downloads manager without touching the native file inventory", async () => {
    await mountHook();
    const source = beat({ assets: { master: { object_id: "d:1" } } as never });
    await act(async () => { await api.handleCloudFiles(source); });
    expect(api.cloudFilesBeat).toBe(source);
    expect(listCloudFilesForBeat).not.toHaveBeenCalled();

    const { task, finish } = deferredTask("t1");
    start.mockReturnValue(task);
    await act(async () => { await api.handleGetCloudFile("MP3"); });
    expect(start).toHaveBeenCalledWith(source, "MP3");
    expect(api.cloudFilesBusyId).toBe("MP3");
    expect(api.cloudDownloadNotice).toMatchObject({ taskId: "t1", kind: "MP3", status: "downloading" });

    await act(async () => { finish({ cancelled: false }); await task.completed; });
    expect(api.cloudFilesBusyId).toBeNull();
    expect(api.cloudFilesDownloadedIds.has("MP3")).toBe(true);
    expect(api.cloudDownloadNotice).toMatchObject({ taskId: "t1", status: "completed" });
  });

  it("treats a cancelled picker as a no-op: no busy state, no notice and no Downloaded mark", async () => {
    await mountHook();
    await act(async () => { await api.handleCloudFiles(beat({ assets: { master: { object_id: "d:1" } } as never })); });
    const { task, finish } = deferredTask("t2");
    start.mockReturnValue(task);
    await act(async () => { await api.handleGetCloudFile("MP3"); });
    expect(api.cloudFilesBusyId).toBe("MP3");

    await act(async () => { finish({ cancelled: true }); await task.completed; });
    expect(api.cloudFilesBusyId).toBeNull();
    expect(api.cloudDownloadNotice).toBeNull();
    expect(api.cloudFilesDownloadedIds.size).toBe(0);
    expect(api.cloudFilesDownloadError).toBeNull();
  });

  it("enables a modal option only for an asset the beat actually has", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const onDownload = vi.fn();
    await act(async () => {
      root!.render(<CloudFilesModal
        beat={beat({ assets: { master: { object_id: "d:1" }, wav: { object_id: "d:2" }, project: null } as never })}
        files={[]} busyId={null} downloadedIds={new Set()} onDownload={onDownload} onClose={() => undefined}
      />);
    });
    const row = (title: string) => Array.from(document.body.querySelectorAll("button"))
      .find(button => button.textContent?.startsWith(title)) as HTMLButtonElement;
    expect(row("MP3").disabled).toBe(false);
    expect(row("WAV").disabled).toBe(false);
    expect(row("Full Project").disabled).toBe(true);
    expect(row("Full Project").textContent).toContain("Unavailable");
    await act(async () => row("WAV").click());
    expect(onDownload).toHaveBeenCalledWith("WAV");

    await act(async () => {
      root!.render(<CloudFilesModal
        beat={beat({ assets: { master: null, wav: null, project: { object_id: "d:3" } } as never })}
        files={[]} busyId={null} downloadedIds={new Set()} onDownload={onDownload} onClose={() => undefined}
      />);
    });
    expect(row("MP3").disabled).toBe(true);
    expect(row("WAV").disabled).toBe(true);
    expect(row("Full Project").disabled).toBe(false);
  });
});
