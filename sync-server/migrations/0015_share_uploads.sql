-- Uploads to shared links in flight (src/shares.ts). Each holds its size
-- against the owner's storage and the link's limits from the moment it's let
-- in, so uploads running at the same time can't all fit in the same free
-- space. The hourly sweep settles ones left behind (a crash between storing
-- a file and recording it): whatever they stored is recorded or deleted.
CREATE TABLE share_uploads (
  token TEXT PRIMARY KEY,
  share_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  key TEXT NOT NULL,          -- the R2 object it writes
  blob TEXT,                  -- the file's id; NULL for a snapshot (manifest)
  size INTEGER NOT NULL,
  started INTEGER NOT NULL
);
CREATE INDEX share_uploads_owner ON share_uploads(owner_id);
CREATE INDEX share_uploads_share ON share_uploads(share_id);
CREATE INDEX share_uploads_started ON share_uploads(started);

-- R2's upload time of a file's counted copy: when two uploads of one file
-- overlap, the copy R2 kept (the one it stored last) is the one counted.
ALTER TABLE share_blobs ADD COLUMN uploaded_at INTEGER NOT NULL DEFAULT 0;
