/**
 * Tags of a real BeatCard, packed by the design system's rule (`packTags`): the tags that fit show their name,
 * the rest become a dot. The real card adds two things: a stable alphabetical order (the stored order is never
 * touched) and the list of hidden tags, which the shared tag peek reveals.
 */
import { packTags } from "../../../design-system/components";

export type CardTags = { names: string[]; dots: string[]; hidden: string[] };

export function cardTags(tags: readonly string[], colors: Readonly<Record<string, string>>, width = 150): CardTags {
  const ordered = [...tags].sort((a, b) => a.localeCompare(b));
  const { names, dots } = packTags(ordered, colors, width);
  return { names, dots, hidden: ordered.slice(names.length) };
}
