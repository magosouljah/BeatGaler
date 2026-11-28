import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const downloads = readFileSync(resolve(process.cwd(), "src/features/downloads/useBeatDownloads.ts"), "utf8");
const modal = readFileSync(resolve(process.cwd(), "src/features/downloads/components/CloudFilesModal.tsx"), "utf8");

describe("App beat download extraction", () => {
  it("routes Web exports through the existing web downloads manager and treats picker cancellation as a no-op", () => {
    expect(downloads).toContain('if (platform.kind === "web")');
    expect(downloads).toContain("platform.downloads.start(beat, kind)");
    expect(downloads).toContain("task.completed.then(result =>");
    expect(downloads).toContain("if (result.cancelled) cancelTrackedDownloadUi(task.id)");
    expect(modal).toContain("beat.assets?.master");
    expect(modal).toContain("beat.assets?.wav");
    expect(modal).toContain("beat.assets?.project");
  });
});
