-- RAP module: Recent Average Price per item, Roblox-style. Every recorded sale moves the RAP
-- a fixed fraction (alpha, 10% by default) toward the sale price:
--     rap' = rap + (price - rap) * alpha        (the first sale sets rap = price)
-- A sale of N units at one unit price applies that N times: rap' = price + (rap - price)(1-alpha)^N.

CREATE TABLE IF NOT EXISTS rap_item (
  game_id      TEXT   NOT NULL REFERENCES game(game_id),
  item_key     TEXT   NOT NULL,
  rap          DOUBLE PRECISION,                 -- NULL until the first sale (or a manual set)
  sales_count  BIGINT NOT NULL DEFAULT 0,
  volume       BIGINT NOT NULL DEFAULT 0,        -- units sold
  last_price   BIGINT,
  last_sale_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, item_key)
);
CREATE INDEX IF NOT EXISTS rap_item_rap_idx ON rap_item (game_id, rap DESC NULLS LAST);

-- One row per recorded sale; UNIQUE(event_id) makes a retried sale count once.
CREATE TABLE IF NOT EXISTS rap_sale (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  game_id     TEXT   NOT NULL,
  item_key    TEXT   NOT NULL,
  event_id    TEXT   NOT NULL,
  price       BIGINT NOT NULL,
  quantity    INT    NOT NULL,
  seller_id   TEXT,
  buyer_id    TEXT,
  rap_before  DOUBLE PRECISION,
  rap_after   DOUBLE PRECISION NOT NULL,
  fingerprint TEXT   NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (game_id, item_key, event_id)
);
CREATE INDEX IF NOT EXISTS rap_sale_item_time_idx ON rap_sale (game_id, item_key, created_at DESC);

-- Daily aggregates (UTC) for price charts, kept up to date by every sale.
CREATE TABLE IF NOT EXISTS rap_daily (
  game_id   TEXT   NOT NULL,
  item_key  TEXT   NOT NULL,
  day       DATE   NOT NULL,
  sales     INT    NOT NULL,
  volume    BIGINT NOT NULL,
  turnover  BIGINT NOT NULL,          -- sum(price * quantity)
  min_price BIGINT NOT NULL,
  max_price BIGINT NOT NULL,
  rap_close DOUBLE PRECISION NOT NULL, -- RAP after the day's last sale
  PRIMARY KEY (game_id, item_key, day)
);

UPDATE role SET permissions = permissions || '{rap:read,rap:write}'::text[]
 WHERE role_id IN ('project:admin', 'project:developer') AND NOT ('rap:read' = ANY (permissions));
UPDATE role SET permissions = permissions || '{rap:read}'::text[]
 WHERE role_id IN ('project:viewer', 'global:auditor') AND NOT ('rap:read' = ANY (permissions));
