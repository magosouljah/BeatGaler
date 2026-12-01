BEGIN;

-- X80-C E3: one row per installation, either linked to its owner or reserved for a limited time, never both.
-- Additive only: no data is copied. Deleting a user removes just its own links.
CREATE TABLE account_installations (
  installation_id text PRIMARY KEY CHECK (installation_id <> ''),
  user_id text REFERENCES users(id) ON DELETE CASCADE,
  linked_at timestamptz,
  reserved_by text,
  reserved_until timestamptz,
  CHECK ((user_id IS NOT NULL AND linked_at IS NOT NULL AND reserved_by IS NULL AND reserved_until IS NULL)
    OR (user_id IS NULL AND linked_at IS NULL AND reserved_by IS NOT NULL AND reserved_until IS NOT NULL))
);
CREATE INDEX account_installations_user_id_idx ON account_installations(user_id);

-- No foreign key: unlinking or relinking an installation keeps the session association.
ALTER TABLE auth_sessions ADD COLUMN installation_id text;

COMMIT;
