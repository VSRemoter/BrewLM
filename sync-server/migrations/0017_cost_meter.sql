-- The cost meter (src/meter.ts, src/limits.ts): what each account, each
-- account's shared links (pub:<id>), callers with no account (__anon__) and
-- the cron jobs (__cron__) have cost today, in billionths of a dollar.
ALTER TABLE request_days ADD COLUMN cost INTEGER NOT NULL DEFAULT 0;
-- The sync guard adds up today's costs every 10 minutes.
CREATE INDEX request_days_day ON request_days(day);
-- Sign-in emails to existing accounts (1) don't count toward the hourly cap
-- for everyone, so a flood of made-up addresses can't lock real users out.
ALTER TABLE sign_ins ADD COLUMN known INTEGER NOT NULL DEFAULT 0;
