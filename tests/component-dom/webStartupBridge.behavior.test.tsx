// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const platformMock = vi.hoisted(() => ({
  platform: {
    kind: "web" as string,
    library: { restoreAuthoritative: vi.fn(), load: vi.fn(), commitSnapshot: vi.fn() },
  },
}));
vi.mock("../../src/platform", () => platformMock);


import { getWebClientId } from "../../src/lib/webClientId";
import { libraryStateManager } from "../../src/lib/libraryStateManager";

beforeEach(() => {
  localStorage.clear();
});

describe("Web startup platform behavior", () => {
  it("uses a stable browser installation id", async () => {
    const persisted = getWebClientId();
    const { webAdapter } = await import("../../src/platform/webAdapter");
    const id = await webAdapter.account.getInstallationId();
    expect(id).toBe(persisted);
    expect(id).toMatch(/^beatgaler-web-/);
    expect(await webAdapter.account.getInstallationId()).toBe(id);
  });

  it("restores the authoritative library through the platform before loading it", async () => {
    const order: string[] = [];
    platformMock.platform.library.restoreAuthoritative.mockImplementation(async () => { order.push("restore"); });
    platformMock.platform.library.load.mockImplementation(async () => { order.push("load"); return [{ id: "b1", tags: [] }]; });
    const beats = await libraryStateManager.reloadAuthoritative();
    expect(order).toEqual(["restore", "load"]);
    expect(beats.map(beat => beat.id)).toEqual(["b1"]);
  });
});
