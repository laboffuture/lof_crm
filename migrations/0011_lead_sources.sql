-- Lead sources: "Manual" becomes "Walk-in"; "Telephony" and "Referral" are added.
-- A Referral lead records who referred the family (staff or a parent) and their name on the lead itself
-- (refBy / refName), so the old free-text custom field "Referral source name" is removed from the form.
-- Safe to run on any database: every step only changes what is still in the old shape.

-- 1. Rename the source in the configuration
UPDATE settings SET data = json_set(data, '$.sources', (
  SELECT json_group_array(json(CASE WHEN json_extract(value, '$.n') = 'Manual'
    THEN json_set(value, '$.n', 'Walk-in', '$.note', 'Created by staff for walk-in visitors')
    ELSE value END))
  FROM json_each(settings.data, '$.sources')))
WHERE key = 'cfg' AND EXISTS (SELECT 1 FROM json_each(settings.data, '$.sources') WHERE json_extract(value, '$.n') = 'Manual');

-- 2. Add the new sources
UPDATE settings SET data = json_insert(data, '$.sources[#]', json('{"n":"Telephony","en":true,"note":"Enquiries received by phone"}'))
WHERE key = 'cfg' AND json_type(data, '$.sources') = 'array'
  AND NOT EXISTS (SELECT 1 FROM json_each(settings.data, '$.sources') WHERE json_extract(value, '$.n') = 'Telephony');
UPDATE settings SET data = json_insert(data, '$.sources[#]', json('{"n":"Referral","en":true,"note":"Referred by a staff member or a parent"}'))
WHERE key = 'cfg' AND json_type(data, '$.sources') = 'array'
  AND NOT EXISTS (SELECT 1 FROM json_each(settings.data, '$.sources') WHERE json_extract(value, '$.n') = 'Referral');

-- 3. Campaigns that belonged to "Manual"
UPDATE settings SET data = json_set(data, '$.camps', (
  SELECT json_group_array(json(CASE WHEN json_extract(value, '$.src') = 'Manual' THEN json_set(value, '$.src', 'Walk-in') ELSE value END))
  FROM json_each(settings.data, '$.camps')))
WHERE key = 'cfg' AND EXISTS (SELECT 1 FROM json_each(settings.data, '$.camps') WHERE json_extract(value, '$.src') = 'Manual');

-- 4. Remove the custom field "Referral source name"
UPDATE settings SET data = json_set(data, '$.fields', (
  SELECT json_group_array(json(value)) FROM json_each(settings.data, '$.fields')
  WHERE json_extract(value, '$.n') IS NOT 'Referral source name'))
WHERE key = 'cfg' AND EXISTS (SELECT 1 FROM json_each(settings.data, '$.fields') WHERE json_extract(value, '$.n') = 'Referral source name');

-- 5. Existing leads
UPDATE docs SET data = json_set(data, '$.src', 'Walk-in')
WHERE type = 'lead' AND json_extract(data, '$.src') = 'Manual';
