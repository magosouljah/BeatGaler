BEGIN;

-- P-4b — Presets de metadatos del Publisher (decisión del propietario 2026-12-05). Aditiva.
-- Un documento por biblioteca: los presets que el usuario guarda para rellenar título, descripción y etiquetas de sus vídeos. Se guardan aquí
-- para que sean los mismos en cualquier dispositivo de la cuenta. No son catálogo ni tocan beats: nada los referencia y se van con la biblioteca.
-- presets_text es el JSON canónico de {nombre: {title, description, tags}} (TEXT, D-08); el módulo valida forma y límites antes de escribir.
-- version: cada guardado exige la versión que el cliente leyó y la incrementa; un guardado sobre una versión antigua se rechaza, no pisa.
CREATE TABLE catalog_publisher_presets (
  user_id text PRIMARY KEY REFERENCES catalog_libraries(user_id) ON DELETE CASCADE,
  presets_text text NOT NULL CHECK (octet_length(presets_text) <= 1048576),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
