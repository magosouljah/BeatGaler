BEGIN;
SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s';

-- Aditiva. El nombre del navegador de cada sesión («Chrome on Windows»), para que su dueño sepa cuál cerrar en Settings.
-- Lo compone el Cloud a partir de dos listas cerradas (session-client-name.js): nunca se guarda el User-Agent.
ALTER TABLE auth_sessions ADD COLUMN client_name text CHECK (client_name IS NULL OR char_length(client_name) BETWEEN 1 AND 40);

COMMIT;
