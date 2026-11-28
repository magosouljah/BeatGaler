import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
const app = [
  readFileSync(resolve(process.cwd(), "src/app/useBeatGalerComposition.ts"), "utf8"),
  readFileSync(resolve(process.cwd(), "src/features/edit/useBeatEditing.ts"), "utf8"),
  readFileSync(resolve(process.cwd(), "src/features/dragdrop/useBeatFileDropRouting.ts"), "utf8"),
  readFileSync(resolve(process.cwd(), "src/features/cloud/beatCloudUpdateBusy.ts"), "utf8"),
].join("\n").replaceAll("../", "./");
const nativeDropOwner = readFileSync(resolve(process.cwd(), "src/features/dragdrop/useNativeLibraryDrop.ts"), "utf8");
const targets = readFileSync(resolve(process.cwd(), "src/features/dragdrop/nativeDropTargets.ts"), "utf8");


describe("task 8.1 native drop target extraction", () => {
  it("moves coordinate, scale, data-* and image classification ownership out of App", () => {
    expect(nativeDropOwner).toContain("resolveNativeFilesystemDropTarget(payload.paths, payload.position)");
    expect(nativeDropOwner).toContain("resolveNativeExternalImageDropTarget(position)");
    expect(app).not.toContain("const elementAtNativePosition =");
    expect(app).not.toContain("const isImagePath =");
    for (const marker of ["window.devicePixelRatio", "document.elementFromPoint", "[data-beat-artwork-id]", "[data-beat-card-id]", "[data-artwork-drop]", "[data-filerole]"]) expect(targets).toContain(marker);
    expect(targets).toContain('[data-library-scroll="true"]');
  });

});
