// Theme of the app on this device: dark (default) or light. The design system reads it from `data-theme` on the document
// root (tokens.css: `:root[data-theme="light"]`). The choice is a per-device preference, kept in localStorage like the other
// Web device preferences (webAdapter). Importing this module applies the remembered theme at once.
import { useSyncExternalStore } from "react";

export type AppTheme = "dark" | "light";
const STORAGE_KEY = "beatgaler:web-theme:v1";
const listeners = new Set<() => void>();

function remembered(): AppTheme {
  try { return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark"; } catch { return "dark"; }
}
let current: AppTheme = "dark";

function apply(theme: AppTheme): void {
  current = theme;
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
}

export function getAppTheme(): AppTheme { return current; }

export function setAppTheme(theme: AppTheme): void {
  try { localStorage.setItem(STORAGE_KEY, theme); } catch { /* private mode: the choice lasts for this visit */ }
  apply(theme);
  // Pieces that measure with the theme's values (as the approved prototype does) measure again.
  window.dispatchEvent(new Event("resize"));
  listeners.forEach(listener => listener());
}

/** The theme and its setter, for the control that changes it. */
export function useAppTheme(): [AppTheme, (theme: AppTheme) => void] {
  const theme = useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getAppTheme, getAppTheme);
  return [theme, setAppTheme];
}

apply(remembered());
