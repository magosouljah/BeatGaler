export type PlatformKind = "web";

export interface PlatformCapabilities {
  browserFileImport: boolean;
  singleBeatDrop: boolean;
  browserObjectPlayback: boolean;
  authorizedCloudPlayback: boolean;
  reviewBeatCloudCommit: boolean;
  browserCloudDownloads: boolean;
  browserCloudEditing: boolean;
  nativeFilesystemDrop: boolean;
  nativeExternalArtworkDrop: boolean;
  directGalerCloudTransport: boolean;
  offlinePackage: boolean;
  youtubePublishing: boolean;
  openProjectInDaw: boolean;
  revealLocalFile: boolean;
  watchFolders: boolean;
  installAppUpdates: boolean;
  trashLifecycle: boolean;
  cloudTrashTransactions: boolean;
  playbackCache: boolean;
  developerTools: boolean;
  localHelper: boolean;
  manualLibraryReorder: boolean;
}

/**
 * Runtime truth for the current Web implementation, not the product roadmap.
 * Planned Web capabilities remain false here until their implementation and tests land.
 */
export const WEB_FOUNDATION_CAPABILITIES: Readonly<PlatformCapabilities> = Object.freeze({
  browserFileImport: true,
  singleBeatDrop: true,
  browserObjectPlayback: true,
  authorizedCloudPlayback: true,
  reviewBeatCloudCommit: true,
  browserCloudDownloads: true,
  browserCloudEditing: true,
  nativeFilesystemDrop: false,
  nativeExternalArtworkDrop: false,
  directGalerCloudTransport: false,
  offlinePackage: false,
  youtubePublishing: false,
  openProjectInDaw: false,
  revealLocalFile: false,
  watchFolders: false,
  installAppUpdates: false,
  trashLifecycle: true,
  cloudTrashTransactions: true,
  playbackCache: false,
  developerTools: false,
  localHelper: false,
  manualLibraryReorder: false,
});
