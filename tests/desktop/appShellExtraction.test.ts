import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const app = readFileSync("src/App.tsx", "utf8");
const beatGalerApp = readFileSync("src/app/BeatGalerApp.tsx", "utf8");
const composition = readFileSync("src/app/useBeatGalerComposition.ts", "utf8");
const shell = readFileSync("src/app/AppShell.tsx", "utf8");
const publishing = readFileSync("src/features/publishing/usePublishingActions.ts", "utf8");

describe("App visual shell extraction", () => {
  it("moves the large visual regions out of App", () => {
    expect(beatGalerApp).toContain("<AppShell scope={scope} />");
    expect(app).not.toContain("{/* Top bar */}");
    expect(app).not.toContain("{/* Selection toolbar */}");
    expect(app).not.toContain("{/* Grid — OS file drag-drop */}");
    expect(shell).toContain("{/* Top bar */}");
    expect(shell).toContain("{/* Selection toolbar */}");
    expect(shell).toContain("{/* Grid — OS file drag-drop */}");
    expect(shell).toContain("<Player");
    expect(shell).toContain("<ImportReviewHost");
    expect(shell).toContain("<JobStatusBar />");
  });

  it("moves shortcuts and YouTube opening to dedicated owners", () => {
    expect(composition).toContain("useAppShortcuts({");
    expect(composition).toContain("usePublishingActions({");
    expect(app).not.toContain("window.addEventListener(\"keydown\"");
    expect(publishing).toContain("Uploading to YouTube");
    expect(publishing).toContain("Bulk upload");
  });

  // Composición de los modales auxiliares (su comportamiento: tests/component-dom/appAuxiliaryModals.test.tsx).
  it("moves both auxiliary modal definitions to their feature owners", () => {
    const wired = [
      composition,
      shell,
      readFileSync("src/features/edit/useBeatEditing.ts", "utf8"),
      readFileSync("src/features/dragdrop/useBeatFileDropRouting.ts", "utf8"),
      readFileSync("src/features/cloud/beatCloudUpdateBusy.ts", "utf8"),
    ].join("\n").replaceAll("../", "./");
    expect(wired).toContain('from "./features/downloads/components/CloudFilesModal"');
    expect(wired).toContain('from "./features/dragdrop/components/BeatFileDropModal"');
    expect(wired).not.toContain("function CloudFilesModal({");
    expect(wired).not.toContain("function BeatFileDropModal({");
  });
});
