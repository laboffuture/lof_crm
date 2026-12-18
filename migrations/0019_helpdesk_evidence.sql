-- Helpdesk: evidence files on tickets (photos, PDFs, documents), uploaded by the requester or the person handling it.
-- The ticket keeps the list of files (name, type, size, who, when); the bytes are stored here in parts of at most 1 MB,
-- because a D1 row holds at most 2 MB.
CREATE TABLE IF NOT EXISTS ticket_file_parts (
  file TEXT NOT NULL,     -- file id, e.g. TF-LOF-T-0001-1a2b3c4d
  ticket TEXT NOT NULL,   -- ticket id
  n INTEGER NOT NULL,     -- part number, from 0
  data BLOB NOT NULL,
  PRIMARY KEY (file, n)
);
CREATE INDEX IF NOT EXISTS ticket_file_parts_ticket ON ticket_file_parts (ticket);
