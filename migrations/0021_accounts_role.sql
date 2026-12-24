-- Accounts role: the accounts team sees only the Accounts view – course payments with their tax, cancelled
-- transactions, refunds and Item Sell invoices of every branch, with the invoice and receipt downloads. Read-only.
-- 1. Every existing resource gets an "Accounts" entry with no rights (only where it is missing, so a later change in
--    Settings → Roles & Permissions is never overwritten).
UPDATE settings SET data = (
  SELECT json_group_object(j.key,
    CASE WHEN json_type(j.value, '$.Accounts') IS NULL THEN json_set(j.value, '$.Accounts', '') ELSE json(j.value) END)
  FROM json_each(settings.data) j
  WHERE j.type = 'object'
)
WHERE key = 'perms';

-- 2. The Accounts view itself: the accounts team, Management and the System Administrator.
UPDATE settings SET data = json_insert(data,
  '$.accounts', json('{"Counsellor":"","Centre Administrator":"","Admissions Head":"","Reception":"","Management":"V","System Administrator":"V","Accounts":"V"}'))
WHERE key = 'perms';
