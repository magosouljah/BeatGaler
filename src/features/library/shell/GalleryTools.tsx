// Header tools of the Gallery: search (a button that turns into the field), sort and Select / Done.
import { useEffect, useRef, useState } from "react";
import { Button, Field, Icon, MenuButton } from "../../../design-system/components";
import type { CatalogOrder } from "../catalog/catalogApi";
import type { SortKey } from "../librarySelectors";

const SORTS: readonly (readonly [SortKey, string])[] = [["manual", "Manual"], ["name", "Name"], ["bpm", "BPM"], ["rating", "Stars"]];

export function GalleryTools({ search, onSearchChange, sort, order, onSortChange, selecting, onToggleSelect }: {
  search: string; onSearchChange: (value: string) => void; sort: SortKey; order: CatalogOrder; onSortChange: (value: SortKey, order: CatalogOrder) => void; selecting: boolean; onToggleSelect: () => void;
}) {
  const filtering = search.trim() !== "";
  // A search with text never closes by itself (focus, menus, Select, Escape): only once the filter is empty.
  const [searching, setSearching] = useState(filtering);
  const field = useRef<HTMLSpanElement>(null);
  // A filter that arrives from outside (restored from the URL) opens the field.
  useEffect(() => { if (filtering) setSearching(true); }, [filtering]);
  useEffect(() => {
    if (!searching || filtering) return;
    const outside = (event: PointerEvent) => { if (!field.current?.contains(event.target as Node)) setSearching(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setSearching(false); };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", key); };
  }, [searching, filtering]);
  return (
    <div className="bgs-tools" role="group" aria-label="Gallery tools">
      {searching ? <span ref={field} className="bgs-search"><Field label="Search beats" icon="search" pill float clearable autoFocus placeholder="Search" value={search} onChange={onSearchChange} /></span>
        : <Button float icon="search" label="Search beats" onClick={() => setSearching(true)} />}
      {/* The current sort carries the arrow; choosing it again flips the direction, another sort starts in its own order. */}
      <MenuButton label="Sort" align="right" stay onPick={(id) => onSortChange(id as SortKey, id === sort && order === "asc" ? "desc" : "asc")}
        items={SORTS.map(([id, label]) => ({ id, label, current: sort === id, trail: sort === id ? <Icon name="down" /> : undefined, flip: order === "desc" }))}>
        {(open, toggle) => <Button float icon="sort" label="Sort beats" aria-haspopup="menu" aria-expanded={open} onClick={toggle} />}
      </MenuButton>
      <Button float={!selecting} variant={selecting ? "primary" : "normal"} aria-pressed={selecting} onClick={onToggleSelect}>{selecting ? "Done" : "Select"}</Button>
    </div>
  );
}
