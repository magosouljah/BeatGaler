import type { Beat } from "../../types";

export function upsertConfirmedBeat(current: Beat[], committed: Beat): Beat[] {
  return current.some(item => item.id === committed.id)
    ? current.map(item => item.id === committed.id ? committed : item)
    : [committed, ...current];
}

