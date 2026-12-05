// The Publisher's metadata presets: one document per library on the server, the same on every device of the account.
import { CatalogApiError } from "../library/catalog/catalogHttp";
import type { CatalogPublisherPresets } from "../library/catalog/catalogCommandsApi";
import type { BeatMetadata } from "./publishPlan";

type Stored = CatalogPublisherPresets["presets"];
export interface PublisherPresetsPort {
  getPublisherPresets(): Promise<CatalogPublisherPresets>;
  putPublisherPresets(presets: Stored, expectedVersion: string): Promise<CatalogPublisherPresets>;
}

const same = (a: Stored[string] | undefined, b: Stored[string]) => a !== undefined && a.title === b.title && a.description === b.description && a.tags === b.tags;

export function createPublisherPresetStore(port: PublisherPresetsPort) {
  // What the server held the last time this device read or saved.
  let base: Stored = {};
  let version = "0";
  const keep = (answer: CatalogPublisherPresets): Record<string, BeatMetadata> => {
    base = answer.presets; version = answer.version;
    return Object.fromEntries(Object.entries(base).map(([name, preset]) => [name, { ...preset, preset: name }]));
  };

  return {
    load: async () => keep(await port.getPublisherPresets()),
    /**
     * Saves the presets as this device has them. If another device saved in the meantime, only what changed here is
     * applied on top of what that device saved, so neither loses its presets.
     */
    async save(presets: Readonly<Record<string, BeatMetadata>>): Promise<Record<string, BeatMetadata>> {
      const wanted: Stored = Object.fromEntries(Object.entries(presets).map(([name, { title, description, tags }]) => [name, { title, description, tags }]));
      try {
        return keep(await port.putPublisherPresets(wanted, version));
      } catch (error) {
        if (!(error instanceof CatalogApiError) || error.code !== "VERSION_CONFLICT") throw error;
        const before = base;
        const theirs = await port.getPublisherPresets();
        const merged = { ...theirs.presets };
        for (const name of Object.keys(before)) if (!(name in wanted)) delete merged[name];
        for (const [name, preset] of Object.entries(wanted)) if (!same(before[name], preset)) merged[name] = preset;
        return keep(await port.putPublisherPresets(merged, theirs.version));
      }
    },
  };
}
