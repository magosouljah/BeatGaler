import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const appShell = readFileSync(resolve(process.cwd(), "src/app/AppShell.tsx"), "utf8");

describe("Issue #97 Drawer Web routing contracts", () => {
  it("does not give the Web Drawer the Desktop cloud commit owner", () => {
    const marker = "onCloudMutationCommit={platform.capabilities.browserCloudEditing ? undefined : commitDrawerCloudMutation}";
    expect(appShell.split(marker).length - 1).toBe(2);
  });
});
