-- Public bots: who may use which command, and anti-spam limits per Discord user.
--   access: { "<command name>" | "*": { "roles": [snowflake], "channels": [snowflake] } }
--           empty lists mean everyone / every channel; "*" applies to commands without their own rule.
--   cooldown_seconds: wait between two commands of the same person.
--   per_minute: most commands one person can run in a minute.
ALTER TABLE discord_bot
  ADD COLUMN IF NOT EXISTS access jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS cooldown_seconds integer NOT NULL DEFAULT 3 CHECK (cooldown_seconds BETWEEN 0 AND 3600),
  ADD COLUMN IF NOT EXISTS per_minute integer NOT NULL DEFAULT 10 CHECK (per_minute BETWEEN 1 AND 120);
