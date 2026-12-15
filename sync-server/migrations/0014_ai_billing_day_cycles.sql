-- BrewLM AI allowances renew on each account's billing day instead of the 1st
-- of the month (src/ai.ts). A cycle is now labelled by its start (ISO date and
-- time, UTC, to the minute) and carries its own start and end.

ALTER TABLE ai_accounts ADD COLUMN cycle_start INTEGER;
ALTER TABLE ai_accounts ADD COLUMN cycle_end INTEGER;
-- The billing day cycles are counted from; NULL on older rows, which pick up
-- their subscription's renewal date at their next rollover.
ALTER TABLE ai_accounts ADD COLUMN anchor INTEGER;

-- Older rows were calendar months ('YYYY-MM'): give them that month's bounds.
UPDATE ai_accounts
   SET cycle_start = CAST(strftime('%s', cycle || '-01') AS INTEGER) * 1000,
       cycle_end = CAST(strftime('%s', cycle || '-01', '+1 month') AS INTEGER) * 1000
 WHERE cycle_start IS NULL;

CREATE INDEX ai_accounts_cycle_end ON ai_accounts(cycle_end);

-- When each finished cycle ended, so refund quotes find the cycles since a payment.
ALTER TABLE ai_spend ADD COLUMN ends_at INTEGER;
UPDATE ai_spend
   SET ends_at = CAST(strftime('%s', cycle || '-01', '+1 month') AS INTEGER) * 1000
 WHERE ends_at IS NULL AND length(cycle) = 7;
