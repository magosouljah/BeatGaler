import type { Beat } from "../types";
import { platform } from "../platform";
import type { PlatformLibrarySyncResult } from "../platform/contracts";

/**
 * Single serialization point for authoritative library operations.
 *
 * Rules:
 *  - Reads and commits delegate to the platform library. The Web PostgreSQL catalog uses its own workspace.
 *  - Only one library reload or commit may be in flight from this renderer.
 *  - Refresh replaces local state from the authority; it never merges a stale render snapshot.
 *  - Callers may update React/local cache only after this manager resolves.
 *  - A failed authority read never erases the last verified snapshot, but it still
 *    rejects so callers cannot mistake stale/reproducible presentation for fresh authority.
 */
class LibraryStateManager {
  private tail: Promise<void> = Promise.resolve();
  private lastVerified: Beat[] | null = null;
  private reloadInFlight: Promise<Beat[]> | null = null;

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => { release = resolve; });
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  reloadAuthoritative(): Promise<Beat[]> {
    if (this.reloadInFlight) return this.reloadInFlight;

    const pending = this.exclusive(async () => {
      await platform.library.restoreAuthoritative();
      const restored = await platform.library.load();
      this.lastVerified = restored.slice();
      return restored;
    });
    this.reloadInFlight = pending;
    void pending.finally(() => {
      if (this.reloadInFlight === pending) this.reloadInFlight = null;
    }).catch(() => {});
    return pending;
  }

  async commitSnapshot(beats: Beat[], reason = "unspecified"): Promise<PlatformLibrarySyncResult> {
    const snapshot = beats.map(beat => ({ ...beat, tags: [...(beat.tags || [])] }));
    return this.exclusive(async () => {
      console.info(`[library-tx] COMMIT reason=${reason} beats=${snapshot.length}`);
      const result = await platform.library.commitSnapshot(snapshot);
      this.lastVerified = snapshot;
      return result;
    });
  }

  verifiedSnapshot(): Beat[] | null {
    return this.lastVerified?.slice() ?? null;
  }
}

export const libraryStateManager = new LibraryStateManager();
