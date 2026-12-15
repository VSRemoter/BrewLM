-- Shared links' cost limits (src/shares.ts).

-- Each link's files, as running totals kept with every change to share_blobs,
-- so the server never adds up a link's files row by row. Adding them up on
-- each request let a link with very many (even empty) files make every
-- public open, upload and sync request read all of those rows.
ALTER TABLE shares ADD COLUMN blob_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shares ADD COLUMN blob_count INTEGER NOT NULL DEFAULT 0;
UPDATE shares SET
  blob_bytes = coalesce((SELECT sum(size) FROM share_blobs b WHERE b.share_id = shares.id), 0),
  blob_count = (SELECT count(*) FROM share_blobs b WHERE b.share_id = shares.id);

-- An owner's links still in use (the storage total, the list, the 50-link cap)
-- without reading the records of links stopped over the past year.
CREATE INDEX shares_owner_live ON shares(owner_id) WHERE stopped_at IS NULL;
-- Links made today, for the daily cap on new links.
CREATE INDEX shares_owner_created ON shares(owner_id, created_at);

-- Uploads to shared links per account per UTC day (the vault has its own cap).
CREATE TABLE share_upload_days (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,                   -- 'YYYY-MM-DD' (UTC)
  n INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);

-- Reports in the past day, per link and for all links: caps on the reports
-- kept and the emails they send.
CREATE INDEX share_reports_created ON share_reports(created_at);
CREATE INDEX share_reports_share_created ON share_reports(share_id, created_at);
