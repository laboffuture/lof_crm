-- Easebuzz sandbox checkout sessions last 15 minutes. Correct outstanding links
-- that were created with the live payment link's 24-hour validity.
UPDATE payment_links
SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+15 minutes')
WHERE provider = 'easebuzz-test'
  AND is_test = 1
  AND status = 'created'
  AND kind IS NOT 'reminder'
  AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+15 minutes') IS NOT NULL
  AND (expires_at IS NULL OR expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+15 minutes'));
