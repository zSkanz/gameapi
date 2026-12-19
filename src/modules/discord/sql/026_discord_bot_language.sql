-- Language of the bot's answers and command descriptions: 'auto' follows each person's Discord
-- language; a locale code ('en', 'pt-BR', ...) fixes it. image_help: the game's own words for
-- where players type an image code, shown as step 2 of the /image answer.
ALTER TABLE discord_bot
  ADD COLUMN IF NOT EXISTS language text NOT NULL DEFAULT 'auto',
  ADD COLUMN IF NOT EXISTS image_help text;
