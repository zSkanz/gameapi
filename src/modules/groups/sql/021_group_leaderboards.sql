-- Leaderboard support: the "top N by X" reads walk these instead of the whole table.
CREATE INDEX IF NOT EXISTS group_balance_board_idx ON group_balance (game_id, currency, amount DESC);
CREATE INDEX IF NOT EXISTS group_item_board_idx ON group_item (game_id, item_key, quantity DESC);
CREATE INDEX IF NOT EXISTS player_group_members_board_idx ON player_group (game_id, kind, member_count DESC);
