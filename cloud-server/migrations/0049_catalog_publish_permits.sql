BEGIN;

-- P-6/P-7 — Permisos de publicación del Publisher. Aditiva.
-- Una fila por cada beat que el usuario manda a publicar en YouTube: quién, qué beat y cuándo. Con ella se cuentan los vídeos del plan (por día y
-- por mes) y se avisa de que un beat ya se publicó, desde cualquier dispositivo. No guarda ningún dato de Google (D4): ni canal, ni vídeo, ni permiso.
-- beat_id no referencia catalog_beats: el permiso sigue contando aunque el beat se borre después. Se va con la biblioteca.
CREATE TABLE catalog_publish_permits (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id text NOT NULL REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  beat_id text NOT NULL CHECK (beat_id <> '' AND octet_length(beat_id) <= 200),
  granted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX catalog_publish_permits_user_time ON catalog_publish_permits (user_id, granted_at);

COMMIT;
