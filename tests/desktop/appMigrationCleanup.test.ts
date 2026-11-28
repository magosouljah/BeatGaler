import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("task 10.3 migration cleanup", () => {
  it("does not pass DOM globals through the application scope", () => {
    const composition = readFileSync("src/app/useBeatGalerComposition.ts", "utf8");
    const shell = readFileSync("src/app/AppShell.tsx", "utf8");
    expect(composition).not.toMatch(/return\s*\{[^}]*\b(?:Event|HTMLElement)\b/s);
    expect(shell).not.toMatch(/const\s*\{[^}]*\b(?:Event|HTMLElement)\b/s);
    expect(shell).toContain('new Event("beatcard:close-menus")');
  });

});
