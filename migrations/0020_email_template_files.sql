-- E-mail templates (Configuration → Email Templates): optional attachments, sent with every e-mail made from the
-- template. A template lists its files as [{ id, name, type, size }]; the details and bytes are kept here, the bytes
-- in parts of at most 1 MB because a D1 row holds at most 2 MB.
CREATE TABLE IF NOT EXISTS email_tpl_files (
  id TEXT PRIMARY KEY,    -- e.g. ETF-1a2b3c4d5e6f7a8b
  name TEXT NOT NULL,
  type TEXT NOT NULL,     -- decided by the server from the extension
  size INTEGER NOT NULL,  -- bytes
  by TEXT NOT NULL,       -- who uploaded it
  at TEXT NOT NULL        -- ISO-8601 UTC
);
CREATE TABLE IF NOT EXISTS email_tpl_file_parts (
  file TEXT NOT NULL,
  n INTEGER NOT NULL,     -- part number, from 0
  data BLOB NOT NULL,
  PRIMARY KEY (file, n)
);
