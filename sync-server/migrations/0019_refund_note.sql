-- The admin's optional note for the email about an approved refund. Kept until
-- the request is decided, so a try that fails doesn't lose it (src/refundReview.ts).
ALTER TABLE refund_asks ADD COLUMN note TEXT;
