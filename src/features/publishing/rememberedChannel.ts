// The channel last connected from this browser, per BeatGaler account: its name and picture, to offer it again with
// one click. Never the Google permission, which lives only in memory (see youtubeAccess).
import type { YouTubeChannel } from "./youtubeAccess";

const key = (accountId: string) => `beatgaler:publisher-channel:${accountId}`;

export function rememberedChannel(accountId: string) {
  return {
    load(): YouTubeChannel | null {
      try {
        const stored = JSON.parse(window.localStorage.getItem(key(accountId)) ?? "null");
        return stored && typeof stored.id === "string" && typeof stored.name === "string"
          ? { id: stored.id, name: stored.name, avatarUrl: typeof stored.avatarUrl === "string" ? stored.avatarUrl : null } : null;
      } catch { return null; }
    },
    save(channel: YouTubeChannel | null): void {
      try {
        if (channel) window.localStorage.setItem(key(accountId), JSON.stringify({ id: channel.id, name: channel.name, avatarUrl: channel.avatarUrl })); else window.localStorage.removeItem(key(accountId));
      } catch { /* a browser without storage just asks for the channel every time */ }
    },
  };
}
