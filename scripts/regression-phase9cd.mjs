import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = relative => readFileSync(path.join(root, relative), "utf8");
const fail = message => { throw new Error(`Phase 9C/9D regression: ${message}`); };

if (!process.argv.includes("--desktop")) {
  const browserArtwork = read("src/features/dragdrop/browserArtwork.ts");
  if (!browserArtwork.includes('application/x-pinterest-closeup-image')) fail("Pinterest custom MIME support disappeared.");
  if (!browserArtwork.includes('i.pinimg.com')) fail("Pinterest CDN recognition disappeared.");
  console.log("PASS Phase 9D shared browser artwork");
}

if (!process.argv.includes("--v1")) {
  const appEntry = read("src/App.tsx");
  const composition = read("src/app/useBeatGalerComposition.ts").replaceAll("../", "./");
  const beatFileDropRouting = read("src/features/dragdrop/useBeatFileDropRouting.ts").replaceAll("../", "./");
  const app = `${appEntry}\n${composition}\n${beatFileDropRouting}`;
  const nativeDropOwner = read("src/features/dragdrop/useNativeLibraryDrop.ts");
  const assetUpdates = read("src/features/edit/useBeatAssetUpdates.ts");
  const projects = read("src/features/projects/useBeatProjects.ts");
  const beatFileDropModal = read("src/features/dragdrop/components/BeatFileDropModal.tsx");
  const controller = read("src/features/dragdrop/htmlDropController.ts");
  const nativeExternalImage = read("src/features/dragdrop/nativeExternalImage.ts");
  const tauriClient = read("src/lib/tauri.ts");
  const rust = read("src-tauri/src/commands.rs");
  const wry = read("scripts/wry-patches/wry-0.54.2-drag_drop.rs");

  // 9C — existing beat slot updates.
  if (!beatFileDropModal.includes('title: "MASTER MP3"') || !beatFileDropModal.includes('role: "main"')) fail("existing-beat MASTER destination disappeared.");
  if (!beatFileDropModal.includes('title: "WAV HQ"') || !beatFileDropModal.includes('role: "wav"')) fail("existing-beat WAV HQ destination disappeared.");
  if (!assetUpdates.includes('uploadDroppedFileToTelegram(beat, filePath, "MASTER")')) fail("MASTER replacement no longer writes the MASTER slot.");
  if (!assetUpdates.includes('uploadDroppedFileToTelegram(beat, filePath, "WAV")')) fail("WAV add/replace no longer writes the WAV slot.");
  if (!assetUpdates.includes('waitForUploadedBeatPlaybackReady(updated)')) fail("MASTER replacement no longer waits for playback readiness.");
  if (!projects.includes('inspectProjectDropSource(filePath)')) fail("PROJECT auto-inspection disappeared.");
  if (!projects.includes('startProjectAssetUpdate(beat, filePath, "projectFile")')) fail("PROJECT file update route disappeared.");
  if (!app.includes('startProjectAssetUpdate(beat, filePath, "projectFolder")') || !projects.includes('kind: "projectFile" | "projectFolder"')) fail("PROJECT folder/Samples update route disappeared.");
  if (!beatFileDropModal.includes('Add folder to Project')) fail("folder-to-PROJECT destination disappeared.");
  if (!app.includes('Project file required')) fail("folder updates no longer require an existing PROJECT.");
  if (!projects.includes('Replace PROJECT ZIP?') || !projects.includes('Replace project file?')) fail("PROJECT replacement confirmation disappeared.");
  if (!nativeDropOwner.includes('if (isBackupFolderPath(filePath))')) fail("direct Backup/Backups drop is no longer rejected.");
  if (!projects.includes('Backup folders were skipped from')) fail("nested Backup/Backups filtering no longer reaches the user.");
  if (!assetUpdates.includes('libraryStateManager.commitSnapshot(refreshed, "dropped-master")')) fail("MASTER replacement lost its authoritative library commit.");
  if (!assetUpdates.includes('libraryStateManager.commitSnapshot(beatsLatestRef.current, "project-sync")')) fail("WAV update lost its authoritative commit.");
  if (!projects.includes('libraryStateManager.commitSnapshot(beatsLatestRef.current, "project-sync")')) fail("PROJECT updates lost an authoritative commit.");
  if (!tauriClient.includes('update_project_archive_from_source')) fail("Tauri client lost PROJECT archive mutation.");
  if (!rust.includes('pub fn update_project_archive_from_source') && !rust.includes('pub async fn update_project_archive_from_source')) fail("Rust lost PROJECT archive mutation.");
  if (!rust.includes('is_forbidden_project_component') || !rust.includes('write_project_directory_zip') || !rust.includes('Backup/old.logicx')) fail("PROJECT mutation lost cross-platform Backup/Backups filtering.");

  // 9D — Pinterest / external artwork isolation.
  if (!nativeExternalImage.includes('__BEATGALER_EXTERNAL_IMAGE_V1__')) fail("native external-image sentinel disappeared.");
  if (!nativeDropOwner.includes('nativeExternalImageSignalFromPaths(incomingPaths)')) fail("native external-image marker is no longer intercepted before filesystem import.");
  if (!nativeDropOwner.includes('native-external-image-drop')) fail("external artwork event route disappeared.");
  if (!nativeDropOwner.includes('URLs never enter Import Beat and are accepted only by an artwork target')) fail("artwork-only URL invariant disappeared.");
  if (!controller.includes('captureArtworkSourcesFromDataTransfer(dt)')) fail("browser fallback lost artwork source capture.");
  if (!wry.includes('i.pinimg.com') || !wry.includes('application/x-pinterest-closeup-image')) fail("WRY Option-2 Pinterest extraction disappeared.");
  if (!wry.includes('CF_HDROP') || !wry.includes('inspect_external_drop')) fail("WRY no longer separates local filesystem and browser payloads.");

  console.log("PASS Phase 9C existing-beat slot updates: MASTER/WAV/PROJECT/folder routes, replacement safety, commits, readiness, and Backup filtering are protected");
  console.log("PASS Phase 9D Pinterest/external artwork: browser/native sources stay artwork-only and isolated from local beat import");
}
