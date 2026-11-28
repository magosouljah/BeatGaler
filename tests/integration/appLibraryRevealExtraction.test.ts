import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const app = readFileSync("src/app/useBeatGalerComposition.ts", "utf8").replaceAll("../", "./");
const reveal = readFileSync("src/features/startup/useLibraryReveal.ts", "utf8");
const loader = readFileSync("src/features/startup/startupLoader.ts", "utf8");

describe("task 9.5 library reveal extraction", () => {
  it("moves reveal and startup-loader ownership out of App", () => {
    expect(app).toContain('import { useLibraryReveal } from "./features/startup/useLibraryReveal";');
    expect(app).toContain("useLibraryReveal({");
    expect(app).not.toContain("const revealBeat = useCallback");
    expect(app).not.toContain("function dismissBeatGalerStartupLoader");
    expect(app).not.toContain("ensureArtworkReady(beat, false)");
    expect(app).not.toContain("ensureArtworkReady(beat, true)");
    expect(loader).toContain('document.getElementById("beatgaler-startup-loader")');
    expect(loader).toContain("loader.remove()");
  });
});
