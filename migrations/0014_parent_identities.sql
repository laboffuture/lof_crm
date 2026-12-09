-- An LMS parent is a person, independent of the student's Family ID. Old email
-- addresses remain aliases so a guardian already linked to a sibling keeps their ID.
CREATE TABLE parent_email_identities (
  is_test INTEGER NOT NULL,
  email TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  name_key TEXT NOT NULL,
  PRIMARY KEY (is_test, email)
);

WITH guardians AS (
  SELECT s.is_test,
         lower(trim(json_extract(parent.value, '$.email'))) AS email,
         lower(trim(COALESCE(json_extract(parent.value, '$.name'), ''))) AS name_key
  FROM docs s, json_each(s.data, '$.parents') parent
  WHERE s.type = 'student' AND json_type(parent.value, '$.email') = 'text'
), delivered AS (
  SELECT is_test, id AS call_id, at,
         lower(trim(json_extract(data, '$.payload.parent_email'))) AS email,
         trim(json_extract(data, '$.payload.parent_id')) AS parent_id
  FROM docs
  WHERE type = 'moodle_sync' AND json_extract(data, '$.op') = 'enrol'
    AND json_extract(data, '$.deliveryMode') = 'live'
    AND (json_extract(data, '$.response.accepted') = 1 OR json_extract(data, '$.response.duplicate') = 1)
), safe_ids AS (
  SELECT is_test, parent_id FROM delivered
  WHERE parent_id <> '' AND email <> ''
  GROUP BY is_test, parent_id HAVING count(DISTINCT email) = 1
), contacts AS (
  SELECT is_test, email,
         CASE WHEN min(name_key) = max(name_key) THEN min(name_key) ELSE '' END AS name_key
  FROM guardians WHERE email <> '' GROUP BY is_test, email
)
INSERT INTO parent_email_identities (is_test, email, parent_id, name_key)
SELECT c.is_test, c.email, COALESCE(
  (SELECT d.parent_id FROM delivered d JOIN safe_ids ok USING (is_test, parent_id)
   WHERE c.name_key <> '' AND d.is_test = c.is_test AND d.email = c.email ORDER BY d.at, d.call_id LIMIT 1),
  CASE WHEN c.is_test = 1 THEN 'TST-PAR-' ELSE 'PAR-' END || upper(hex(randomblob(16)))
), c.name_key FROM contacts c;

UPDATE docs AS s
SET data = json_set(s.data, '$.parents', json((
  SELECT json_group_array(json(g.data)) FROM (
    SELECT CASE WHEN p.parent_id IS NULL THEN j.value ELSE json_set(j.value, '$.id', p.parent_id) END AS data
    FROM json_each(s.data, '$.parents') j
    LEFT JOIN parent_email_identities p ON p.is_test = s.is_test
      AND p.email = lower(trim(json_extract(j.value, '$.email')))
      AND p.name_key <> '' AND p.name_key = lower(trim(json_extract(j.value, '$.name')))
    ORDER BY j.key
  ) g
))), version = version + 1
WHERE s.type = 'student' AND json_type(s.data, '$.parents') = 'array';
