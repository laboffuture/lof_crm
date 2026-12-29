-- B2B Engagement: schools and organisations, their pipeline, quotations, communication log and day plan.
-- Two roles: B2B Sales Head (whole team, approves quotations) and B2B Sales Executive (own accounts only).
-- The B2B team has no access to the families' (B2C) screens.
-- 1. Every existing resource gets the two roles with no rights (only where missing, so later changes stay).
UPDATE settings SET data = (
  SELECT json_group_object(j.key,
    json_set(
      CASE WHEN json_type(j.value, '$."B2B Sales Head"') IS NULL THEN json_set(j.value, '$."B2B Sales Head"', '') ELSE json(j.value) END,
      '$."B2B Sales Executive"',
      COALESCE(json_extract(j.value, '$."B2B Sales Executive"'), '')))
  FROM json_each(settings.data) j
  WHERE j.type = 'object'
)
WHERE key = 'perms';

-- 2. The B2B rights.
UPDATE settings SET data = json_insert(data,
  '$.b2b', json('{"Counsellor":"","Centre Administrator":"","Admissions Head":"","Reception":"","Management":"V","System Administrator":"VCED","Accounts":"","B2B Sales Head":"VCEA","B2B Sales Executive":"VCE"}'),
  '$.b2b_quotes', json('{"Counsellor":"","Centre Administrator":"","Admissions Head":"","Reception":"","Management":"VA","System Administrator":"VCED","Accounts":"","B2B Sales Head":"VCEA","B2B Sales Executive":"VCE"}'),
  '$.b2b_setup', json('{"Counsellor":"","Centre Administrator":"","Admissions Head":"","Reception":"","Management":"V","System Administrator":"VCED","Accounts":"","B2B Sales Head":"VE","B2B Sales Executive":""}'))
WHERE key = 'perms';

-- 3. Helpdesk for the B2B team, like other staff: see and raise their own tickets (only where Helpdesk exists).
UPDATE settings SET data = json_set(data,
  '$.helpdesk."B2B Sales Head"', 'VC',
  '$.helpdesk."B2B Sales Executive"', 'VC')
WHERE key = 'perms' AND json_type(data, '$.helpdesk') = 'object';
