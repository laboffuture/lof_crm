-- Lead categories: every new lead starts as "New" and gets Hot / Warm / Cold at the first communication;
-- "Not Interested" is replaced by "Lost Lead" (a lost lead with a lost reason and remarks).
-- Safe to run on any database: every step only changes what is still in the old shape.

-- 1. Routing weight for the new categories (a New lead counts like a Warm one; a lost lead counts nothing)
UPDATE settings SET data = json_set(data, '$.routing.weights.New', 2)
WHERE key = 'cfg' AND json_type(data, '$.routing.weights') = 'object' AND json_type(data, '$.routing.weights.New') IS NULL;
UPDATE settings SET data = json_set(data, '$.routing.weights."Lost Lead"', 0)
WHERE key = 'cfg' AND json_type(data, '$.routing.weights') = 'object' AND json_type(data, '$.routing.weights."Lost Lead"') IS NULL;

-- 2. Leads closed as Not Interested become lost leads; their reason is kept as the lost reason
UPDATE docs SET
  status = 'Lost',
  data = json_set(data, '$.cat', 'Lost Lead', '$.status', 'Lost',
    '$.lostReason', COALESCE(NULLIF(json_extract(data, '$.closeReason'), ''), 'Not interested'), '$.closeReason', '')
WHERE type = 'lead' AND json_extract(data, '$.cat') = 'Not Interested' AND json_extract(data, '$.status') = 'Closed';
UPDATE docs SET data = json_set(data, '$.cat', 'Lost Lead')
WHERE type = 'lead' AND json_extract(data, '$.cat') = 'Not Interested';

-- 3. Open leads nobody has spoken to yet (no first call, still at "New Lead") are "New" until their first communication
UPDATE docs SET data = json_set(data, '$.cat', 'New')
WHERE type = 'lead' AND json_extract(data, '$.status') = 'Open' AND json_extract(data, '$.stage') = 'New Lead'
  AND json_extract(data, '$.fc') IS NULL AND json_extract(data, '$.cat') IN ('Hot', 'Warm', 'Cold');
