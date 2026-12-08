// Features the approved design shows but the product does not have yet. One switch per feature: the control is drawn in
// its place, switched off, with a "Coming soon" note. To turn a feature on, set its switch to false and wire its control
// where it is rendered (each one is marked with the feature's name).
import type { ReactNode } from "react";
import type { MenuItem } from "../../../design-system/components";

export const COMING_SOON = {
  people: true,       // Places menu
  profile: true,      // Places menu and account menu
  inbox: true,        // account menu
  folders: true,      // selection dock: Add to folder
  quickPacks: true,   // selection dock: Quick Pack
  bulkDownload: true, // selection dock: Download
};
export type SoonFeature = keyof typeof COMING_SOON;
export const SOON_NOTE = "Coming soon";

/** A menu entry of a feature: while the feature is off it carries the note and cannot be chosen (shell.css). */
export const soonItem = (feature: SoonFeature, item: Extract<MenuItem, { kind?: "item" }>): MenuItem =>
  COMING_SOON[feature] ? { ...item, trail: <span className="bgs-soon-note">{SOON_NOTE}</span> } : item;

/** A control of a feature that is still off: the note shows under the pointer. */
export function Soon({ children }: { children: ReactNode }) {
  return <span className="bgs-soon" data-note={SOON_NOTE}>{children}</span>;
}
