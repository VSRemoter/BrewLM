-- Cost guards from the second audit (2026-12-15).

-- Shared-link files to delete from storage (src/shares.ts). Written in the
-- same transaction that stops counting a file, so a request cut off before
-- its storage delete can't leave the file there, counted against no one. The
-- hourly sweep deletes what's still listed (unless it's counted again by then).
CREATE TABLE share_r2_deletes (
  key TEXT PRIMARY KEY,       -- the R2 object
  share_id TEXT NOT NULL,
  blob TEXT,                  -- the file's id; NULL for a snapshot (manifest)
  created_at INTEGER NOT NULL
);
CREATE INDEX share_r2_deletes_created ON share_r2_deletes(created_at);
CREATE INDEX share_uploads_key ON share_uploads(key);

-- Sign-in attempts and page fetches by time: the per-address, per-email and
-- global counts, and the clean-up of old rows, without reading the table.
CREATE INDEX sign_ins_created ON sign_ins(created_at);
CREATE INDEX page_fetches_created ON page_fetches(created_at);

-- The inbox behind each address (refunds.ts inboxOf: a.b+x@gmail.com and
-- ab@gmail.com are one), so a free trial is given once per inbox (auth.ts).
ALTER TABLE users ADD COLUMN inbox TEXT;
UPDATE users SET inbox = (
  SELECT CASE WHEN d = 'gmail.com' THEN replace(n, '.', '') ELSE n END || '@' || d
  FROM (
    SELECT
      CASE WHEN instr(l, '+') > 1 THEN substr(l, 1, instr(l, '+') - 1) ELSE l END AS n,
      CASE WHEN dm = 'googlemail.com' THEN 'gmail.com' ELSE dm END AS d
    FROM (
      SELECT lower(substr(users.email, 1, instr(users.email, '@') - 1)) AS l,
             lower(substr(users.email, instr(users.email, '@') + 1)) AS dm
    )
  )
);
CREATE INDEX users_inbox ON users(inbox);
-- New accounts per hour, for the sync guard (src/syncGuard.ts).
CREATE INDEX users_created ON users(created_at);
