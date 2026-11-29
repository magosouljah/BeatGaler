// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Beat } from "../../src/types";

const renameTagEverywhere = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../src/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/tauri")>()),
  renameTagEverywhere,
}));

import { getTagColor, setTagColor } from "../../src/lib/tagColors";
import { useTagRename } from "../../src/features/tags/useTagRename";
import TagRenameDialog from "../../src/features/tags/components/TagRenameDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tagBeat = (id: string, tags: string[]) => ({ id, name: id, tags, mp3_path: "", wav_path: null }) as unknown as Beat;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let api!: ReturnType<typeof useTagRename>;
let currentBeats: Beat[] = [];
const replaceTagFilter = vi.fn();

function Harness({ initial }: { initial: Beat[] }) {
  const [beats, setBeats] = useState(initial);
  currentBeats = beats;
  api = useTagRename({ beats, setBeats, replaceTagFilter });
  return null;
}

async function mountHook(initial: Beat[]) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<Harness initial={initial} />); });
}

type DialogProps = React.ComponentProps<typeof TagRenameDialog>;
async function mountDialog(overrides: Partial<DialogProps>) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const props: DialogProps = {
    rename: { oldTag: "dark", newTag: "dim", stage: "name" },
    busy: false, error: null, affectedCount: 2, mp3Count: 1, wavCount: 1,
    onNewTagChange: vi.fn(), onContinue: vi.fn(), onBack: vi.fn(), onCancel: vi.fn(), onConfirm: vi.fn(),
    ...overrides,
  };
  await act(async () => { root!.render(<TagRenameDialog {...props} />); });
  return props;
}
const button = (label: string) => Array.from(document.body.querySelectorAll("button"))
  .find(item => item.textContent?.trim() === label) as HTMLButtonElement;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  renameTagEverywhere.mockClear();
  replaceTagFilter.mockClear();
  localStorage.clear();
});

describe("tag rename hook", () => {
  it("renames in place keeping each beat's tag order, drops duplicates, and replaces the active filter", async () => {
    await mountHook([tagBeat("a", ["trap", "Dark", "mood"]), tagBeat("b", ["dim", "dark"]), tagBeat("c", ["other"])]);
    setTagColor("dark", "#FF3B30");
    await act(async () => api.openTagRename(" Dark "));
    expect(api.affectedCount).toBe(2);
    await act(async () => api.setNewTag("dim"));
    await act(async () => api.continueTagRename());
    expect(api.tagRename?.stage).toBe("confirm");
    await act(async () => { await api.confirmTagRename(); });

    expect(renameTagEverywhere).toHaveBeenCalledWith("dark", "dim", expect.stringMatching(/^tag-rename-/));
    expect(currentBeats.map(item => item.tags)).toEqual([["trap", "dim", "mood"], ["dim"], ["other"]]);
    expect(replaceTagFilter).toHaveBeenCalledWith("dark", "dim");
    expect(getTagColor("dim")).toBe("#FF3B30");
    expect(getTagColor("dark")).toBeNull();
    expect(api.tagRename).toBeNull();
    expect(api.tagRenameBusy).toBe(false);
  });

  it("keeps the dialog open with feedback and leaves beats untouched when the rename fails", async () => {
    renameTagEverywhere.mockRejectedValueOnce(new Error("journal locked"));
    await mountHook([tagBeat("a", ["dark"])]);
    await act(async () => api.openTagRename("dark"));
    await act(async () => api.setNewTag("dim"));
    await act(async () => api.continueTagRename());
    await act(async () => { await api.confirmTagRename(); });
    expect(api.tagRenameError).toContain("journal locked");
    expect(api.tagRename).not.toBeNull();
    expect(api.tagRenameBusy).toBe(false);
    expect(currentBeats[0].tags).toEqual(["dark"]);
    expect(replaceTagFilter).not.toHaveBeenCalled();
  });
});

describe("tag rename dialog", () => {
  it("name stage: states that order is preserved, cancels, and only continues with a different name", async () => {
    const props = await mountDialog({});
    expect(document.body.textContent).toContain("Rename tag globally");
    expect(document.body.textContent).toContain("The original metadata order will be preserved");
    await act(async () => button("Cancel").click());
    expect(props.onCancel).toHaveBeenCalledOnce();
    expect(button("Continue").disabled).toBe(false);
    await act(async () => button("Continue").click());
    expect(props.onContinue).toHaveBeenCalledOnce();
    await act(async () => { root!.render(<TagRenameDialog {...props} rename={{ oldTag: "dark", newTag: " Dark ", stage: "name" }} />); });
    expect(button("Continue").disabled).toBe(true);
  });

  it("confirm stage: warns about the recovery journal, shows errors, and locks Back/confirm while busy or with nothing affected", async () => {
    const props = await mountDialog({ rename: { oldTag: "dark", newTag: "dim", stage: "confirm" }, error: "boom" });
    expect(document.body.textContent).toContain("A recovery journal will roll back an interrupted operation on the next start.");
    expect(document.body.textContent).toContain("boom");
    await act(async () => button("Back").click());
    expect(props.onBack).toHaveBeenCalledOnce();
    await act(async () => button("Rename everywhere").click());
    expect(props.onConfirm).toHaveBeenCalledOnce();

    await act(async () => { root!.render(<TagRenameDialog {...props} busy />); });
    expect(button("Back").disabled).toBe(true);
    expect(button("Renaming…").disabled).toBe(true);
    await act(async () => { root!.render(<TagRenameDialog {...props} affectedCount={0} />); });
    expect(button("Rename everywhere").disabled).toBe(true);
    expect(button("Back").disabled).toBe(false);
  });
});
