import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const app = [
  readFileSync(resolve(root, "src/app/useBeatGalerComposition.ts"), "utf8"),
  readFileSync(resolve(root, "src/app/AppShell.tsx"), "utf8"),
].join("\n").replaceAll("../", "./");
const startupBootstrap = readFileSync(resolve(root, "src/features/startup/useStartupBootstrap.ts"), "utf8");
const artworkHydration = readFileSync(resolve(root, "src/features/artwork/useArtworkHydration.ts"), "utf8");

describe("App 2.3 helper extraction", () => {
  it("moves the requested helper ownership out of App without leaving duplicate implementations", () => {
    for (const importPath of [
      "./features/library/libraryPresentationCache",
      "./features/library/libraryFingerprints",
      "./features/dragdrop/pathHelpers",
    ]) {
      expect(app).toContain(importPath);
    }

    expect(artworkHydration).toContain('from "./decodeArtworkDataUrl"');
    expect(startupBootstrap).toContain('from "../cloud/interruptedUploadJournal"');

    for (const localDefinition of [
      "function fileNameFromPath(",
      "function extensionFromPath(",
      "function isBackupFolderPath(",
      "function readActiveCloudUploads(",
      "function writeActiveCloudUploads(",
      "function markCloudUploadActive(",
      "function clearCloudUploadActive(",
      "function loadCachedBeats(",
      "function saveCachedBeats(",
      "function cloudBeatFingerprint(",
      "function drawerMetadataCommitFingerprint(",
      "function libraryViewFingerprint(",
      "function loadCachedSort(",
      "function saveCachedSort(",
      "function preserveLoadedArtwork(",
      "function clearUploadPreviewCache(",
      "function decodeArtworkDataUrl(",
    ]) {
      expect(app).not.toContain(localDefinition);
    }
  });

});
