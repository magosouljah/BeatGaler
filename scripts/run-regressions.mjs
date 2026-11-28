import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const buildDir = path.join(root, ".regression-build");
const localTsc = path.join(root, "node_modules", "typescript", "bin", "tsc");

function fail(message) {
  console.error(`FAIL regression guard: ${message}`);
  process.exit(1);
}

rmSync(buildDir, { recursive: true, force: true });
try {
  const tscArgs = ["-p", path.join(root, "scripts", "tsconfig.regressions.json")];
  if (existsSync(localTsc)) {
    execFileSync(process.execPath, [localTsc, ...tscArgs], { cwd: root, stdio: "inherit" });
  } else {
    const command = process.platform === "win32" ? "tsc.cmd" : "tsc";
    try {
      execFileSync(command, tscArgs, { cwd: root, stdio: "inherit" });
    } catch {
      fail("TypeScript is not installed. Run npm install/npm ci first.");
    }
  }
  execFileSync(process.execPath, [path.join(buildDir, "scripts", "regression-dragdrop.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(buildDir, "scripts", "regression-playback-readiness.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(buildDir, "scripts", "regression-beat-runtime-state.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "regression-direct-manager-only.mjs"), "--v1"], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "regression-phase9cd.mjs"), "--v1"], {
    cwd: root,
    stdio: "inherit",
  });

  const appEntry = readFileSync(path.join(root, "src", "App.tsx"), "utf8");
  const composition = readFileSync(path.join(root, "src", "app", "useBeatGalerComposition.ts"), "utf8").replaceAll("../", "./");
  const rootDomainOwners = [
    readFileSync(path.join(root, "src", "features", "session", "useMutationAvailability.ts"), "utf8"),
    readFileSync(path.join(root, "src", "features", "startup", "useCloudLibraryRecovery.ts"), "utf8"),
    readFileSync(path.join(root, "src", "features", "cloud", "useCloudBeatTransfer.ts"), "utf8"),
    readFileSync(path.join(root, "src", "features", "import", "useImportEntry.ts"), "utf8"),
    readFileSync(path.join(root, "src", "features", "edit", "useBeatEditing.ts"), "utf8"),
    readFileSync(path.join(root, "src", "features", "dragdrop", "useBeatFileDropRouting.ts"), "utf8"),
    readFileSync(path.join(root, "src", "features", "cloud", "beatCloudUpdateBusy.ts"), "utf8"),
  ].join("\n").replaceAll("../", "./");
  const app = `${appEntry}\n${composition}\n${rootDomainOwners}`;
  const drawerSource = readFileSync(path.join(root, "src", "components", "Drawer.tsx"), "utf8");
  const beatCard = readFileSync(path.join(root, "src", "components", "BeatCard.tsx"), "utf8");
  const audioHook = readFileSync(path.join(root, "src", "hooks", "useAudio.ts"), "utf8");
  const playbackController = readFileSync(path.join(root, "src", "features", "playback", "usePlaybackController.ts"), "utf8");
  if (!audioHook.includes('beatgaler:audio-playing') || !playbackController.includes('window.addEventListener("beatgaler:audio-playing"')) fail("Playback runtime no longer waits for the real HTMLAudioElement playing event.");
  if (beatCard.includes("onDropArtwork")) fail("BeatCard reintroduced its own artwork drop pipeline.");
  if (!app.includes('input[type="range"]') && !readFileSync(path.join(root, "src", "components", "Player.tsx"), "utf8").includes('type="range"')) fail("Volume range control could not be located for cursor regression coverage.");
  if (!beatCard.includes('slotUpdateComplete') || !beatCard.includes('detail.success')) fail("BeatCard lost the green completion animation for existing-beat updates.");
  const settingsPanel = readFileSync(path.join(root, "src", "components", "SettingsPanel.tsx"), "utf8");
  const cloudServer = [
    readFileSync(path.join(root, "cloud-server", "server.js"), "utf8"),
    readFileSync(path.join(root, "cloud-server", "server-core.js"), "utf8"),
  ].join("\n");
  // T25 (b52649f): el Cloud ya no sirve la papelera/INDEX legacy (library-index-publication.js eliminado). Las guardas de ese flujo
  // en el servidor se sustituyen por guardas de retirada; las de Desktop (Rust) siguen vigilando su propio código fuente.
  const retiredCloudRoute = (route) => new RegExp(`app\\.(get|post|put|patch|delete)\\(\\s*["'\`]${route.replace(/[/.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`).test(cloudServer);
  if (!settingsPanel.includes("setTrashItems([]);")) fail("Settings Trash must disappear immediately after permanent-delete confirmation.");
  if (!settingsPanel.includes("Deleting ${requested} beat")) fail("Settings Trash lost its non-blocking background-delete status.");
  // E58 (be37174): la papelera de Ajustes usa la del catálogo cuando la composición la aporta (trashSource) y, si no, platform.trash.
  if (!settingsPanel.includes("const remaining = await (props.trashSource ?? platform.trash).listBeats();")) fail("Settings Trash must recover real rows through the platform boundary if background deletion could not be queued.");
  if (cloudServer.includes("await flushPendingTopicDeletes(account, beatgalerUserId)")) fail("Library requests must never block on physical Telegram Trash cleanup.");
  // La papelera nativa (TRASH→PURGED y limpieza física durable) vive en cloud-server/catalog/purge.js y la prueban las suites T15/faults.
  for (const route of ["/beats/delete-topics-batch", "/transport/trash/purge", "/library/upsert", "/library/get"]) {
    if (retiredCloudRoute(route)) fail(`Retired legacy Cloud route ${route} was registered again (T25).`);
  }

  const emptyTrashBlock = settingsPanel.match(/const emptyTrash = \(\) => \{[\s\S]*?\n  \};\n  const emptyPresetTrash/);
  if (!emptyTrashBlock) fail("Could not locate Settings emptyTrash implementation.");
  if (emptyTrashBlock[0].includes("confirm(")) fail("Beat Empty Trash reintroduced a blocking native confirmation dialog.");
  if (!emptyTrashBlock[0].includes("void (async () =>")) fail("Beat Empty Trash must enqueue/reconcile in background without blocking the click handler.");
  if (!beatCard.includes("if (!playbackInteractive || playbackBlocked) {") || !beatCard.includes("CARD_PLAY_REJECTED") || !beatCard.includes("onPlay(beat);")) fail("BeatCard must ignore Play clicks while playback is unavailable or upload/playback preparation is active.");
  if (!app.includes("Retry upload") && !beatCard.includes("Retry upload")) fail("Individual failed-upload Retry disappeared.");
  if (!drawerSource.includes("Skip beat") || !drawerSource.includes("Cancel import")) fail("Review no longer separates skipping one candidate from cancelling the remaining import.");
  // T25/X1f: el INDEX de Telegram y la copia/verificación PROJECT por MASTER se retiraron de direct-transport-control.js; no deben volver.
  const directTransportControl = readFileSync(path.join(root, "cloud-server", "direct-transport-control.js"), "utf8");
  for (const retired of ['pinMasterIndexMessage', 'commitIndexCopyOnWriteWithMaster', 'verifyProjectMediaFromClient', 'copyLegacyProjectPartFromClient']) {
    if (directTransportControl.includes(retired)) fail("Retired MASTER INDEX/PROJECT transport code reappeared in direct-transport-control.js: " + retired);
  }
  // X1g: el helper de flood-wait de Telegram (sin llamador de produccion) se retiro; no debe reaparecer.
  if (!beatCard.includes('pointerEvents: visible ? "auto" : "none"')) fail("Visible cached cards lost the pointer path required for progressive playback.");
if (!beatCard.includes('if (!interactive) return;') || !beatCard.includes('if (interactive && selectMode)') || !beatCard.includes('dragEnabled && interactive')) fail("Cached presentation can mutate before authority verification.");
  if (!settingsPanel.includes('Connect to the internet before permanently emptying beat Trash.')) fail("Beat Trash can be permanently emptied offline again.");
  if (!cloudServer.includes('telegramTransportReachable')) fail("Cloud status lost runtime Telegram reachability probing.");
  if (!cloudServer.includes('telegramPublicEdgeReachable')) fail("Connectivity must probe Telegram's public edge; a local Bot API response is not enough.");
  if (cloudServer.includes('telegramReachabilityProbe = { checkedAt:')) fail("Connectivity reintroduced a stale positive reachability cache across Wi-Fi/app restart transitions.");
  if (!cloudServer.includes('telegramTransportReachable(null)')) fail("Unlinked-vs-offline status is ambiguous again when no linked account is in server memory.");
  if (cloudServer.includes('TEST: MASTER missing from cloud')) fail("Production MASTER streaming still contains a hard-coded test 404 fault injection.");
} finally {
  rmSync(buildDir, { recursive: true, force: true });
}

console.log("PASS V1 regression guards");
