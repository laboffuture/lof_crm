-- Instalments 40 / 30 / 30: the 2nd is due 90 days and the 3rd 150 days after the first payment.
-- Payment terms can now carry one due day per instalment (days, counted from the first payment); this sets it on
-- every 40 / 30 / 30 term that does not have its own due days yet. Enrolments made earlier keep their schedule.
UPDATE settings SET data = json_set(data, '$.payTerms', (
  SELECT json_group_array(json(CASE
    WHEN json_extract(value, '$.split') = '[40,30,30]' AND json_type(value, '$.days') IS NULL
    THEN json_set(value, '$.days', json('[0,90,150]'))
    ELSE value END))
  FROM json_each(settings.data, '$.payTerms')))
WHERE key = 'cfg' AND json_type(data, '$.payTerms') = 'array';
