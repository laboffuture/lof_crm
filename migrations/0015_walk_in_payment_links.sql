CREATE UNIQUE INDEX IF NOT EXISTS ix_walk_in_payment_link_enrolment
ON payment_links(enrollment_id) WHERE kind='walk-in';
