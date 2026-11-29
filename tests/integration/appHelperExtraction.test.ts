import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeArtworkDataUrl } from "../../src/features/artwork/decodeArtworkDataUrl";
import {
  clearCachedBeats,
  clearUploadPreviewCache,
  loadCachedBeats,
  loadCachedSort,
  saveCachedBeats,
  saveCachedSort,
} from "../../src/features/library/libraryPresentationCache";
import { setActiveWebAccountId } from "../../src/features/auth/activeWebAccount";
import type { Beat } from "../../src/types";
import {
  cloudBeatFingerprint,
  drawerMetadataCommitFingerprint,
  libraryViewFingerprint,
} from "../../src/features/library/libraryFingerprints";
import {
  clearCloudUploadActive,
  markCloudUploadActive,
  readActiveCloudUploads,
} from "../../src/features/cloud/interruptedUploadJournal";
import {
  extensionFromPath,
  fileNameFromPath,
  isBackupFolderPath,
} from "../../src/features/dragdrop/pathHelpers";

function beat(overrides: Partial<Beat> = {}): Beat {
  return {
    id: "beat-1",
    name: "Beat One",
    bpm: "120",
    key: "Cm",
    tags: ["dark", "trap"],
    rating: 4,
    color: "#111111",
    color2: "#222222",
    mp3_path: "C:\\staging\\beat.mp3",
    wav_path: "C:\\staging\\beat.wav",
    playback_path: "C:\\staging\\play.mp3",
    folder_path: "C:\\staging",
    telegram_file_id: "file-1",
    telegram_message_id: 42,
    image_base64: "data:image/png;base64,AAAA",
    image_preview_base64: null,
    other_files: ["C:\\staging\\notes.txt"],
    ...overrides,
  } as Beat;
}

describe("App 2.3 helper extraction", () => {
  beforeEach(() => { setActiveWebAccountId("user-A"); localStorage.clear(); });
  afterEach(() => setActiveWebAccountId(null));

  it("preserves every storage key used by the library cache, sort preference and upload journal", () => {
    const sample = [beat()];
    // Web: the library cache is scoped per confirmed account.
    saveCachedBeats(sample);
    expect(JSON.parse(localStorage.getItem("beatvault:library:v2:user-A")!)).toMatchObject({ version: 2, owner_user_id: "user-A" });
    expect(localStorage.getItem("beatvault:library:v1")).toBeNull();
    expect(loadCachedBeats()?.map(item => item.id)).toEqual(["beat-1"]);
    clearCachedBeats();
    expect(localStorage.getItem("beatvault:library:v2:user-A")).toBeNull();

    // Sort preference and upload preview cache keys.
    saveCachedSort("bpm");
    expect(localStorage.getItem("beatvault:sort:v2")).toBe("bpm");
    localStorage.setItem("beatvault:sort:v2", "name");
    expect(loadCachedSort()).toBe("name");
    localStorage.setItem("beatvault:upload-cache:v1", "stale");
    clearUploadPreviewCache();
    expect(localStorage.getItem("beatvault:upload-cache:v1")).toBeNull();

    // Desktop-shaped runtime keeps the unscoped keys.
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    try {
      saveCachedBeats(sample);
      expect(Array.isArray(JSON.parse(localStorage.getItem("beatvault:library:v1")!))).toBe(true);
      markCloudUploadActive(beat());
      expect(JSON.parse(localStorage.getItem("beatgaler:active-cloud-uploads:v1")!)[0].beatId).toBe("beat-1");
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  });

  it("settles artwork decoding on load, on decode(), and as failed after the 2.5 s timeout", async () => {
    vi.useFakeTimers();
    const originalImage = globalThis.Image;
    let decodeImpl: (() => Promise<void>) | undefined;
    let last: { onload?: () => void } | null = null;
    class FakeImage {
      onload?: () => void; onerror?: () => void; src = "";
      get decode() { return decodeImpl; }
      constructor() { last = this; }
    }
    (globalThis as unknown as { Image: unknown }).Image = FakeImage;
    try {
      // Never loads: only the timeout settles it, and exactly at 2500 ms.
      let result: boolean | undefined;
      void decodeArtworkDataUrl("data:image/png;base64,AAAA").then(value => { result = value; });
      await vi.advanceTimersByTimeAsync(2499);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toBe(false);

      // Loading before the timeout wins.
      let loaded: boolean | undefined;
      void decodeArtworkDataUrl("data:image/png;base64,AAAA").then(value => { loaded = value; });
      last!.onload!();
      await vi.advanceTimersByTimeAsync(0);
      expect(loaded).toBe(true);

      // image.decode(), when present, also settles it as decoded.
      decodeImpl = () => Promise.resolve();
      let decoded: boolean | undefined;
      void decodeArtworkDataUrl("data:image/png;base64,AAAA").then(value => { decoded = value; });
      await vi.advanceTimersByTimeAsync(0);
      expect(decoded).toBe(true);
    } finally {
      (globalThis as unknown as { Image: unknown }).Image = originalImage;
      vi.useRealTimers();
    }
  });

  it("preserves the cloud fingerprint fields and keeps presentation artwork out of cloud metadata comparison", () => {
    const original = beat();
    const presentationOnlyChange = beat({
      image_base64: "data:image/png;base64,DIFFERENT",
      image_preview_base64: "data:image/png;base64,PREVIEW",
    });

    expect(cloudBeatFingerprint(presentationOnlyChange)).toBe(cloudBeatFingerprint(original));
    expect(drawerMetadataCommitFingerprint(presentationOnlyChange)).not.toBe(drawerMetadataCommitFingerprint(original));
    // Exact field order and separators (\u001f tags, \u001e cloud fields, \u001d view/drawer fields, \u001c rows).
    expect(cloudBeatFingerprint(original)).toBe(
      ["beat-1", "Beat One", "120", "Cm", "dark\u001ftrap", "4", "#111111", "#222222", "file-1", "42"].join("\u001e"),
    );
    expect(libraryViewFingerprint([original, beat({ id: "beat-2" })])).toBe([
      ["beat-1", "Beat One", "", "file-1", "42", "120", "Cm", "dark\u001ftrap", "4"].join("\u001d"),
      ["beat-2", "Beat One", "", "file-1", "42", "120", "Cm", "dark\u001ftrap", "4"].join("\u001d"),
    ].join("\u001c"));
    expect(drawerMetadataCommitFingerprint(original).split("\u001d")).toHaveLength(3);
  });

  it("preserves interrupted-upload journal payloads and staging paths", () => {
    const source = beat({
      samples_path: "C:\\staging\\Samples",
      stems_path: "C:\\staging\\Stems",
      flp_path: "C:\\staging\\Beat.flp",
      als_path: null,
      loop_path: "C:\\staging\\loop.wav",
    });

    markCloudUploadActive(source);
    expect(readActiveCloudUploads()).toEqual([{
      beatId: source.id,
      beatName: source.name,
      stagingPaths: [
        source.mp3_path,
        source.wav_path,
        source.playback_path,
        source.folder_path,
        source.samples_path,
        source.stems_path,
        source.flp_path,
        source.loop_path,
        ...(source.other_files ?? []),
      ],
    }]);

    clearCloudUploadActive(source.id);
    expect(readActiveCloudUploads()).toEqual([]);
    expect(localStorage.getItem("beatgaler:active-cloud-uploads:v2:user-A")).toBeNull();
  });

  it("preserves Windows/POSIX path naming, extensions and Backup filtering", () => {
    expect(fileNameFromPath("C:\\Music\\Beat.WAV")).toBe("Beat.WAV");
    expect(fileNameFromPath("/Music/Beat.WAV")).toBe("Beat.WAV");
    expect(extensionFromPath("C:\\Music\\Beat.WAV")).toBe("wav");
    expect(extensionFromPath("README")).toBe("");
    expect(isBackupFolderPath("C:\\Project\\Backup")).toBe(true);
    expect(isBackupFolderPath("/Project/Backups")).toBe(true);
    expect(isBackupFolderPath("/Project/Samples")).toBe(false);
  });
});
