-- Every refund is decided by the admin, on a page the request's email links to
-- (src/refundReview.ts).
--
-- first_refunds now holds each account's latest approved refund: when it was
-- made, and the subscriptions to end with it.

ALTER TABLE refund_asks ADD COLUMN token_hash TEXT;      -- of the review link's token
ALTER TABLE refund_asks ADD COLUMN why TEXT;             -- "What went wrong?", until it's decided
ALTER TABLE refund_asks ADD COLUMN decision TEXT;        -- 'refunded' | 'declined'
ALTER TABLE refund_asks ADD COLUMN decided_at INTEGER;
ALTER TABLE refund_asks ADD COLUMN claimed_at INTEGER NOT NULL DEFAULT 0; -- a decision is going through
ALTER TABLE refund_asks ADD COLUMN amount INTEGER;       -- cents before tax, once approved
ALTER TABLE refund_asks ADD COLUMN parts TEXT;           -- JSON [{ id, leave }]: what each payment should have left, so a retry never pays twice
ALTER TABLE refund_asks ADD COLUMN problem TEXT;         -- what went wrong with the last try, shown on the page
CREATE UNIQUE INDEX refund_asks_token ON refund_asks(token_hash);
