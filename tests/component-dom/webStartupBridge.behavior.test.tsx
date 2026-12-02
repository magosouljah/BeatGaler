// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const platformMock = vi.hoisted(() => ({
  platform: {
    kind: "web" as string,
    events: { listen: vi.fn(async () => () => {}) },
    library: { restoreAuthoritative: vi.fn(), load: vi.fn(), commitSnapshot: vi.fn() },
  },
}));
vi.mock("../../src/platform", () => platformMock);


import { getWebClientId } from "../../src/lib/webClientId";
import { useBeatDownloads } from "../../src/features/downloads/useBeatDownloads";
import { libraryStateManager } from "../../src/lib/libraryStateManager";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  platformMock.platform.events.listen.mockClear();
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

  describe("native background-download listener", () => {
    let host: HTMLDivElement;
    let root: Root;

    async function mountDownloads() {
      function Probe() {
        useBeatDownloads({ connectionState: "online" });
        return null;
      }
      host = document.createElement("div");
      root = createRoot(host);
      await act(async () => { root.render(<Probe />); });
    }

    afterEach(async () => { await act(async () => { root.unmount(); }); });

    it("is never attached in the Web build", async () => {
      await mountDownloads();
      expect(platformMock.platform.events.listen).not.toHaveBeenCalled();
    });

  });
});
