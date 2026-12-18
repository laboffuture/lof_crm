-- Lead category "Enrolled": set by the server once the student is enrolled and paid (paid in full, or the first
-- instalment of an instalment plan). This gives it to the leads whose enrolment is already paid; the category they
-- had is kept in origCat. Safe to run again: leads that are already Enrolled are left alone.
UPDATE docs SET
  data = json_set(data, '$.origCat', json_extract(data, '$.cat'), '$.cat', 'Enrolled'),
  version = version + 1,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE type = 'lead' AND COALESCE(json_extract(data, '$.cat'), '') <> 'Enrolled' AND id IN (
  SELECT o.ref1 FROM docs o JOIN docs e ON e.type = 'enrollment' AND e.ref2 = o.id
  WHERE o.type = 'opp' AND COALESCE(json_extract(e.data, '$.status'), '') <> 'Withdrawn' AND (
    json_extract(e.data, '$.payStatus') = 'Paid' OR (
      json_array_length(e.data, '$.sched') >= 2 AND COALESCE(json_extract(e.data, '$.paid'), 0) >= (
        SELECT json_extract(s.value, '$.amt') FROM json_each(e.data, '$.sched') s
        WHERE json_extract(s.value, '$.amt') > 0 ORDER BY CAST(s.key AS INTEGER) LIMIT 1
      ) - 0.005
    )
  )
);
