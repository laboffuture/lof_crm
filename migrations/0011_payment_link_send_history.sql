CREATE TABLE payment_link_sends (
  id INTEGER PRIMARY KEY,
  link_id TEXT NOT NULL REFERENCES payment_links(id) ON DELETE CASCADE,
  sent_by TEXT,
  sent_by_id TEXT,
  sent_via TEXT,
  sent_to TEXT,
  recipient TEXT,
  sent_at TEXT NOT NULL,
  comm_id TEXT,
  status TEXT
);

CREATE INDEX ix_payment_link_sends_link ON payment_link_sends(link_id, sent_at DESC, id DESC);
CREATE INDEX ix_payment_link_sends_sender ON payment_link_sends(link_id, sent_by_id);
CREATE INDEX ix_payment_links_history ON payment_links(is_test, created_at DESC, id DESC);

INSERT INTO payment_link_sends (link_id, sent_by, sent_by_id, sent_via, sent_to, sent_at)
SELECT id, sent_by, sent_by_id, sent_via, sent_to, sent_at FROM payment_links WHERE sent_at IS NOT NULL;
