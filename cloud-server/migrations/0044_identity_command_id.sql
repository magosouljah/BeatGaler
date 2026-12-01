BEGIN;

ALTER TABLE users ADD COLUMN identity_command_id uuid NULL;

COMMIT;
