import { describe, expect, it } from "vitest";
import fs from "node:fs";

const app = fs.readFileSync("src/app/useBeatGalerComposition.ts", "utf8").replaceAll("../", "./");
const hook = fs.readFileSync("src/features/tags/useTagRename.ts", "utf8");

describe("App tag rename extraction", () => {
  it("moves global rename operation and operation state to useTagRename", () => {
    expect(app).toContain('useTagRename({ beats, setBeats, replaceTagFilter })');
    expect(app).not.toContain('renameTagEverywhere(');
    expect(app).not.toContain('const [tagRenameBusy');
    expect(hook).toContain('await renameTagEverywhere(oldTag, newTag, jobId)');
    expect(hook).toContain('registerJob(jobId');
    expect(hook).toContain('updateJob(jobId, { status: "processing"');
    expect(hook).toContain('updateJob(jobId, { status: "error", message })');
  });
});

const appShell = fs.readFileSync("src/app/AppShell.tsx", "utf8");

describe("App tag rename dialog composition", () => {
  it("mounts the dialog from AppShell, not from the composition hook", () => {
    expect(appShell).toContain('<TagRenameDialog');
    expect(app).not.toContain('Rename tag globally</div>');
  });
});
