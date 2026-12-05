// The Publisher's metadata presets, kept in this browser for each account. They never travel to the servers.
import type { BeatMetadata } from "./publishPlan";

const keyOf = (accountId: string) => `beatgaler:publisher-presets:${accountId}`;

export function loadPublisherPresets(accountId: string): Record<string, BeatMetadata> {
  const presets: Record<string, BeatMetadata> = {};
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(keyOf(accountId)) ?? "{}");
    if (!stored || typeof stored !== "object") return presets;
    for (const [name, value] of Object.entries(stored)) {
      if (!value || typeof value !== "object") continue;
      const { title, description, tags } = value as Partial<BeatMetadata>;
      if (typeof title === "string" && typeof description === "string" && typeof tags === "string") presets[name] = { title, description, tags, preset: name };
    }
  } catch { /* unreadable storage: start without presets */ }
  return presets;
}

export function savePublisherPresets(accountId: string, presets: Readonly<Record<string, BeatMetadata>>): void {
  try {
    localStorage.setItem(keyOf(accountId), JSON.stringify(presets));
  } catch { /* storage full or blocked: the presets last for this visit only */ }
}
