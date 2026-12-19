-- Short-lived image codes: a code works for ttl_seconds after it is created (or approved), then
-- it is purged with its pixels. 0 = codes never expire. keep_latest: a new picture from the same
-- uploader replaces their previous one, so each player holds one code at a time.
ALTER TABLE image_settings
  ADD COLUMN IF NOT EXISTS ttl_seconds integer NOT NULL DEFAULT 3600 CHECK (ttl_seconds BETWEEN 0 AND 2592000),
  ADD COLUMN IF NOT EXISTS keep_latest boolean NOT NULL DEFAULT true;

ALTER TABLE image_code ADD COLUMN IF NOT EXISTS expires_at timestamptz;
CREATE INDEX IF NOT EXISTS image_code_expires_idx ON image_code (expires_at) WHERE expires_at IS NOT NULL;

-- Uploads per uploader per day, counted apart from image_code: with keep_latest and expiry the
-- rows themselves go away, and the daily limit must still hold.
CREATE TABLE IF NOT EXISTS image_upload_day (
  game_id     TEXT    NOT NULL REFERENCES game(game_id),
  uploader_id TEXT    NOT NULL,
  day         DATE    NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
  uploads     INT     NOT NULL DEFAULT 0,
  PRIMARY KEY (game_id, uploader_id, day)
);
