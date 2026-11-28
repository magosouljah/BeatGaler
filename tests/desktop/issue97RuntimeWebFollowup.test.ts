import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}

describe("Issue #97 production runtime follow-up", () => {
  it("routes browser drops through browser File owners, not Desktop path staging", () => {
    const app = source("src/app/useBeatGalerComposition.ts").replaceAll("../", "./");
    const uploadQueue = source("src/features/cloud/useCloudUploadQueue.ts");
    const htmlDropOwner = source("src/features/dragdrop/useHtmlLibraryDrop.ts");
    const controller = source("src/features/dragdrop/htmlDropController.ts");
    expect(app).toContain("browserFileImport: platform.capabilities.browserFileImport");
    expect(app).toContain("importDroppedBrowserFiles,");
    expect(htmlDropOwner).toContain("onBrowserLibraryFileDrop: browserFileImport ? importDroppedBrowserFiles : undefined");
    expect(htmlDropOwner).toContain("onBrowserBeatFileDrop: browserFileImport ? handleBrowserBeatFileDrop : undefined");
    expect(uploadQueue).toContain("platform.cloudData.commitImportedBeat(beat)");
    expect(controller).toContain("options.onBrowserBeatFileDrop");
  });

  it("does not let Web card warming queue native cooking ahead of Play", () => {
    const app = source("src/app/useBeatGalerComposition.ts").replaceAll("../", "./");
    const revealOwner = source("src/features/startup/useLibraryReveal.ts");
    const playbackController = source("src/features/playback/usePlaybackController.ts");
    expect(playbackController).toContain('if (!platform.capabilities.playbackCache || !cloudSessionVerified || connectionState !== "online") return;');
    expect(app).toContain("nativeParallelism: isTauriAvailable ? 6 : 1");
    expect(revealOwner).toContain("Math.min(nativeParallelism, queue.length)");
  });
});
