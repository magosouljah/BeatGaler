// Publishing a beat takes a permit from the server: that is where the plan's video limits are counted and where it is
// remembered which beats were already published, the same on every device. Nothing about Google is stored there.
import { CatalogApiError } from "../library/catalog/catalogHttp";
import type { CatalogPublishPermits } from "../library/catalog/catalogCommandsApi";

export interface PublishPermitsPort {
  getPublishPermits(): Promise<CatalogPublishPermits>;
  grantPublishPermits(beatIds: string[]): Promise<CatalogPublishPermits>;
}

/** Why the plan gives no permit now, in words for the user. */
export function limitMessage(detail: Record<string, unknown>, requested: number): string {
  const limit = Number(detail.limit);
  const allowance = `Your plan allows ${limit} ${limit === 1 ? "video" : "videos"} ${detail.window === "month" ? "every 30 days" : "a day"}.`;
  if (requested > limit) return `${allowance} Publish ${limit === 1 ? "one" : `${limit} or fewer`} at a time.`;
  const retry = typeof detail.retry_at === "string" ? new Date(detail.retry_at) : null;
  if (!retry || !Number.isFinite(retry.valueOf())) return allowance;
  const when = retry.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return `${allowance} You can publish ${requested === 1 ? "this beat" : `these ${requested} beats`} after ${when}.`;
}

export function createPublishPermits(port: PublishPermitsPort) {
  // The beats that already hold a permit in this Publisher: trying one again does not spend another.
  const held = new Set<string>();
  return {
    /** When each beat was last sent to publish, by beat id. */
    published: async (): Promise<Record<string, string>> => (await port.getPublishPermits()).published,
    /** Takes a permit for each beat that holds none. Returns null when all are granted, or why the plan refuses. */
    async request(beatIds: readonly string[]): Promise<string | null> {
      const wanted = beatIds.filter((id) => !held.has(id));
      if (!wanted.length) return null;
      try {
        await port.grantPublishPermits(wanted);
      } catch (error) {
        if (error instanceof CatalogApiError && error.code === "PUBLISH_LIMIT") return limitMessage(error.detail, wanted.length);
        throw error;
      }
      for (const id of wanted) held.add(id);
      return null;
    },
  };
}
