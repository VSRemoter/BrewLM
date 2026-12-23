-- Where each Polar subscription's payments stand (src/billing.ts), kept apart
-- from the subscription itself because orders and subscriptions arrive in any order.
CREATE TABLE subscription_billing (
  polar_subscription_id TEXT PRIMARY KEY,
  started_at INTEGER,                  -- when the subscription began
  period_start INTEGER,                -- the current period's start
  past_due_since INTEGER,              -- when a payment first failed; NULL while it's paid up
  state_at INTEGER NOT NULL DEFAULT 0, -- Polar's modified_at of the state above (newest wins)
  paid_at INTEGER                      -- the newest paid order's date
);

-- BrewLM AI requests in progress, per account (src/aiSlots.ts).
CREATE TABLE ai_inflight (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  cost REAL NOT NULL,                  -- rough most it can cost, US dollars
  expires_at INTEGER NOT NULL          -- forgotten after this if its end was missed
);
CREATE INDEX ai_inflight_user ON ai_inflight(user_id, expires_at);
