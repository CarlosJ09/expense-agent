-- STRICT tables make SQLite enforce column types instead of silently storing
-- '12.5' in an INTEGER column. CHECK constraints are the last line of defence
-- behind zod validation: even a buggy tool can't write an invalid row.

CREATE TABLE IF NOT EXISTS categories (
  name TEXT PRIMARY KEY
) STRICT;

CREATE TABLE IF NOT EXISTS transactions (
  id              INTEGER PRIMARY KEY,
  source_email_id TEXT    NOT NULL UNIQUE,
  date            TEXT    CHECK (date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  amount_cents    INTEGER CHECK (amount_cents IS NULL OR amount_cents >= 0),
  currency        TEXT    CHECK (currency IN ('DOP', 'USD')),
  merchant        TEXT,
  category        TEXT    REFERENCES categories (name),
  type            TEXT    NOT NULL CHECK (type IN ('purchase', 'refund', 'other')),
  reference       TEXT,   -- authorization / reference number printed in the alert, if any
  confidence      REAL    NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  status          TEXT    NOT NULL CHECK (status IN ('ok', 'needs_review')),
  review_reason   TEXT,
  created_at      TEXT    NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions (date);
CREATE INDEX IF NOT EXISTS idx_transactions_dup ON transactions (amount_cents, date);

-- Emails the agent looked at and decided were not transactions (promotions,
-- exact duplicates...). Together with transactions.source_email_id this tells
-- us which emails are already processed, so a re-sync never redoes work.
CREATE TABLE IF NOT EXISTS ignored_emails (
  source_email_id TEXT PRIMARY KEY,
  reason          TEXT NOT NULL,
  created_at      TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS sync_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
