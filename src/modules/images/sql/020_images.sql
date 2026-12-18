-- Image codes: a player uploads a picture (e.g. through a Discord bot), the API shrinks it,
-- stores the pixels and hands back a short code. In game, the code loads the picture into an
-- EditableImage. Pixels are stored ready to draw: RGBA8, zstd-compressed (Roblox's
-- EncodingService:DecompressBuffer reads zstd), so a load is one indexed read and no re-encoding.

CREATE TABLE IF NOT EXISTS image_code (
  game_id      TEXT        NOT NULL REFERENCES game(game_id),
  code         TEXT        NOT NULL,                 -- 5 chars, no look-alikes (0/O, 1/I)
  status       TEXT        NOT NULL DEFAULT 'approved' CHECK (status IN ('pending', 'approved', 'rejected')),
  width        INT         NOT NULL,
  height       INT         NOT NULL,
  content_hash TEXT        NOT NULL,                 -- sha256 of the stored pixels: same picture = same code
  rgba_zstd    BYTEA       NOT NULL,
  preview_png  BYTEA       NOT NULL,
  uploader_id  TEXT,                                 -- e.g. the Discord user id
  label        TEXT,
  source       TEXT,                                 -- 'url' | 'upload'
  loads        BIGINT      NOT NULL DEFAULT 0,
  last_load_at TIMESTAMPTZ,
  reviewed_by  TEXT,
  reviewed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, code),
  UNIQUE (game_id, content_hash)
);
-- Both blobs are already compressed: skip TOAST's own compression attempt.
ALTER TABLE image_code ALTER COLUMN rgba_zstd SET STORAGE EXTERNAL, ALTER COLUMN preview_png SET STORAGE EXTERNAL;
CREATE INDEX IF NOT EXISTS image_code_recent_idx ON image_code (game_id, created_at DESC);
CREATE INDEX IF NOT EXISTS image_code_status_idx ON image_code (game_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS image_code_uploader_idx ON image_code (game_id, uploader_id, created_at DESC) WHERE uploader_id IS NOT NULL;

-- Per-game rules. No row = the defaults below.
CREATE TABLE IF NOT EXISTS image_settings (
  game_id              TEXT    PRIMARY KEY REFERENCES game(game_id),
  require_approval     BOOLEAN NOT NULL DEFAULT false,
  max_size             INT     NOT NULL DEFAULT 256 CHECK (max_size BETWEEN 16 AND 1024),
  max_images           INT     NOT NULL DEFAULT 10000 CHECK (max_images BETWEEN 1 AND 1000000),
  per_uploader_per_day INT     NOT NULL DEFAULT 20 CHECK (per_uploader_per_day BETWEEN 0 AND 100000),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

UPDATE role SET permissions = permissions || '{images:read,images:write}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer', 'global:operator') AND NOT ('images:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{images:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('images:read' = ANY (permissions));
