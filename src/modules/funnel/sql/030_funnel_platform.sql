-- Which platform a run was played on, so a funnel can be read in total or per platform.
--
-- Free text, no enum and no registry table: Roblox does not tell a game the exact device, so the
-- GAME decides what it calls things ("Mobile", "Console" + "PlayStation"). A category exists from
-- the first run that names it. Reads fold case, so "playstation" and "PlayStation" are one.
--
-- Nullable with no default: adding the columns rewrites nothing, and every run recorded before
-- this stays NULL, which the panel shows as "Not informed".
ALTER TABLE funnel_run
  ADD COLUMN IF NOT EXISTS platform    TEXT,
  ADD COLUMN IF NOT EXISTS subplatform TEXT;

COMMENT ON COLUMN funnel_run.platform IS
  'The first platform reported for this run, never replaced by a later one. A run is counted in
   exactly one category, so the categories always add up to the total, also when a player starts
   on a phone and finishes on a PC. subplatform is only ever filled in for that same platform.';
