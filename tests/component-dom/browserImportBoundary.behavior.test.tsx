// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";
import * as dialog from "../../src/lib/dialog";
import { platform } from "../../src/platform";
import { DESKTOP_CAPABILITIES, WEB_FOUNDATION_CAPABILITIES } from "../../src/platform/capabilities";
import { useBrowserImport } from "../../src/features/import/useBrowserImport";
import type { ImportReviewQueueState } from "../../src/features/import/useImportSession";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Cualquier función del cliente nativo (Tauri) que se invoque durante el import del navegador se registra aquí.
const nativeCalls = vi.hoisted(() => [] as string[]);
vi.mock("../../src/lib/tauri", async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(Object.entries(actual).map(([name, value]) => [
    name,
    typeof value === "function" ? (...args: unknown[]) => { nativeCalls.push(name); return (value as (...a: unknown[]) => unknown)(...args); } : value,
  ]));
});

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let importFiles: ((files: File[]) => Promise<void>) | null = null;

function Harness() {
  const [dropImporting, setDropImporting] = useState(false);
  const [, setReviewQueue] = useState<ImportReviewQueueState | null>(null);
  importFiles = useBrowserImport({
    dropImporting,
    setDropImporting,
    rejectOfflineMutation: () => false,
    setDropActive: () => undefined,
    setShowAdd: () => undefined,
    setReviewQueue,
    completeImmediateReviewPreparation: () => undefined,
    resetImportResolutionState: () => undefined,
  }).importDroppedBrowserFiles;
  return <div />;
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (root) await act(async () => root!.unmount());
  root = null; host?.remove(); host = null; importFiles = null; nativeCalls.length = 0;
});

describe("browser import boundary (Web)", () => {
  it("never reaches the native client while turning a dropped File into a Review candidate", async () => {
    const beat = { id: "browser-1", name: "Beat", bpm: 120, key: "c", tags: [], rating: 0, mp3_path: "browser://browser-1" } as Beat;
    vi.spyOn(platform.importer, "fromFile").mockReturnValue({ beat, hydrated: Promise.resolve(beat), release: vi.fn() } as any);
    vi.spyOn(dialog, "appAlert").mockResolvedValue(undefined as any);
    host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
    await act(async () => { root!.render(<Harness />); });
    await act(async () => { await importFiles!([new File(["x"], "beat.mp3", { type: "audio/mpeg" })]); });
    await act(async () => { await importFiles!([new File(["x"], "a.mp3"), new File(["y"], "b.mp3")]); });
    expect(nativeCalls).toEqual([]);
  });

  it("enables browser import and the Review cloud commit only on Web", () => {
    expect(WEB_FOUNDATION_CAPABILITIES.browserFileImport).toBe(true);
    expect(WEB_FOUNDATION_CAPABILITIES.reviewBeatCloudCommit).toBe(true);
    expect(DESKTOP_CAPABILITIES.browserFileImport).toBe(false);
    expect(DESKTOP_CAPABILITIES.reviewBeatCloudCommit).toBe(false);
  });
});
