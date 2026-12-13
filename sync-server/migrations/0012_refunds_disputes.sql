-- Refunds, cancelling and disputes (src/refunds.ts, src/disputes.ts).

-- The one full refund a person can give themself, within 14 days of its first
-- plan payment. Claimed before any money moves, so it happens once.
CREATE TABLE first_refunds (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  inbox TEXT NOT NULL,                 -- the email without aliases (refunds.ts inboxOf): once per inbox
  claimed_at INTEGER NOT NULL,         -- when the latest attempt began
  subscriptions TEXT NOT NULL,         -- JSON: the Polar subscription ids to end with it
  net_amount INTEGER,                  -- cents before tax, once refunded
  refunded_at INTEGER,
  ended_at INTEGER                     -- the subscriptions are ended (the hourly cron retries)
);
CREATE INDEX first_refunds_inbox ON first_refunds(inbox);

-- Other refunds people asked for, one per payment; the admin decides.
CREATE TABLE refund_asks (
  order_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  emailed_at INTEGER
);

-- Payment disputes, from Polar's webhooks.
CREATE TABLE disputes (
  id TEXT PRIMARY KEY,
  user_id TEXT,                        -- null when the payment isn't a known account's
  order_id TEXT,
  status TEXT NOT NULL,                -- Polar's: early_warning, prevented, needs_response, under_review, won, lost
  amount INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  notified_status TEXT                 -- the status the admin was last emailed about
);
CREATE INDEX disputes_user ON disputes(user_id);

-- 1: this block also stops every purchase, not only BrewLM AI (disputes).
ALTER TABLE ai_blocks ADD COLUMN purchases INTEGER NOT NULL DEFAULT 0;
