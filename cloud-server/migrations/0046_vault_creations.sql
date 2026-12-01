BEGIN;

-- X80-C E4: durable evidence of a possible external creation, including after assignment or user deletion.
-- Additive only. No foreign key or expiry: neither a cascade nor elapsed time proves that no group exists.
CREATE TABLE vault_creations (
  user_id text PRIMARY KEY CHECK (user_id <> ''),
  attempt_id uuid NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  created_chat_id text
);

COMMIT;
