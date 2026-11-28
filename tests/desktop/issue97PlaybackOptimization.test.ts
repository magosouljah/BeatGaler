import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}


describe("Issue #97 definitive Web startup + playback architecture", () => {
  it("wires the real App caller to UI sort routing and authoritative reconcile", () => {
    const app = source("src/app/useBeatGalerComposition.ts").replaceAll("../", "./");
    const libraryViewState = source("src/features/library/useLibraryViewState.ts");

    expect(app).toContain('import { useLibraryViewState } from "./features/library/useLibraryViewState";');
    expect(app).toContain('import { useWebPlaybackSortRouting } from "./features/playback/useWebPlaybackSortRouting";');
    expect(app).toContain('import { useWebLibraryReconciled } from "./features/library/useWebLibraryReconciled";');
    expect(libraryViewState).toContain("const [sortBy, setSortBy] = useState<SortKey>(() => loadCachedSort());");
    expect(libraryViewState).toContain("saveCachedSort(sortBy);");

    const viewState = app.indexOf("const { search, setSearch, sortBy, setSortBy } = useLibraryViewState();");
    const sortRouting = app.indexOf('useWebPlaybackSortRouting(sortBy, beats, platform.kind === "web");', viewState);
    const reconcileCallback = app.indexOf("const onWebLibraryReconciled = useCallback((incoming: Beat[]) => {", sortRouting);
    const mergeUploads = app.indexOf("const next = mergeActiveUploads(incoming, current, getActiveUploadIds());", reconcileCallback);
    const updateLatest = app.indexOf("beatsLatestRef.current = next;", mergeUploads);
    const reconcileHook = app.indexOf('useWebLibraryReconciled(platform.kind === "web", onWebLibraryReconciled);', updateLatest);

    expect(viewState).toBeGreaterThanOrEqual(0);
    expect(sortRouting).toBeGreaterThan(viewState);
    expect(reconcileCallback).toBeGreaterThan(sortRouting);
    expect(mergeUploads).toBeGreaterThan(reconcileCallback);
    expect(updateLatest).toBeGreaterThan(mergeUploads);
    expect(reconcileHook).toBeGreaterThan(updateLatest);
  });

});
