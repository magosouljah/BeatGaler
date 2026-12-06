// Once the account's gallery is open, brings in the beats this browser holds from the guest gallery (see guestMigration).
import { useEffect, useRef } from "react";
import { browserGuestBeatBox } from "./guestBeatBox";
import { startGuestMigration, type GuestMigrationPorts } from "./guestMigration";

export function useGuestMigration({ accountId, ready, importBeat, onImported, onLimit }: {
  accountId: string;
  /** The gallery already shows what the server confirms. */
  ready: boolean;
  importBeat: GuestMigrationPorts["importBeat"];
  onImported: () => void;
  onLimit: () => void;
}) {
  const ports = useRef({ importBeat, onImported, onLimit });
  ports.current = { importBeat, onImported, onLimit };
  const again = useRef<() => void>(() => {});
  useEffect(() => {
    if (!ready) return;
    const run = startGuestMigration(
      { box: browserGuestBeatBox(), accountId, importBeat: (input) => ports.current.importBeat(input), locks: typeof navigator !== "undefined" ? navigator.locks ?? null : null },
      (result) => { if (result.imported.length) ports.current.onImported(); if (result.limit) ports.current.onLimit(); },
    );
    again.current = run.again;
    return () => { again.current = () => {}; run.stop(); };
  }, [accountId, ready]);
  /** Tries again at once: the plan changed or room was made. */
  return { again: () => again.current() };
}
