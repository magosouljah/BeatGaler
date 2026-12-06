// Once the account's gallery is open, brings in the beats this browser holds from the guest gallery (see guestMigration).
import { useEffect, useRef } from "react";
import { track } from "../analytics/analytics";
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
    let failureCounted = false;
    const run = startGuestMigration(
      { box: browserGuestBeatBox(), accountId, importBeat: (input) => ports.current.importBeat(input), locks: typeof navigator !== "undefined" ? navigator.locks ?? null : null },
      (result) => {
        if (result.imported.length) { track("guest_migration_completed", { beats: result.imported.length }); ports.current.onImported(); }
        // Counted once, however many retries follow; the reason tells a full plan from something to retry.
        if (result.waiting && !failureCounted) { failureCounted = true; track("guest_migration_failed", { beats: result.waiting, reason: result.limit ? "plan_limit" : "pending" }); }
        if (result.limit) ports.current.onLimit();
      },
    );
    again.current = run.again;
    return () => { again.current = () => {}; run.stop(); };
  }, [accountId, ready]);
  /** Tries again at once: the plan changed or room was made. */
  return { again: () => again.current() };
}
