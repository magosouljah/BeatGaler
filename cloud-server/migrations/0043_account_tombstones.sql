BEGIN;

-- X111: durable tombstone of a deleted BeatGaler account. Additive only: the users, vaults and catalog rows
-- stay untouched, and there is no foreign key, so no cascade can ever remove a tombstone.
-- A row here means the account must never sign in or be rebuilt again, in any process or after a restart.
CREATE TABLE account_tombstones (
  user_id text PRIMARY KEY CHECK (length(user_id) BETWEEN 1 AND 200),
  receipt_id text CHECK (receipt_id IS NULL OR length(receipt_id) BETWEEN 1 AND 200),
  source text NOT NULL CHECK (source IN ('ACCOUNT_DELETE', 'LEGACY_STATE_FILE')),
  deleted_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
