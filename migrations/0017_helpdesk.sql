-- Helpdesk: internal staff tickets. Tickets are documents (docs.type 'ticket'); ref1 = assignee, ref2 = the key of the
-- form they were sent from, so a repeated click cannot raise the same ticket twice.
CREATE UNIQUE INDEX IF NOT EXISTS ux_ticket_key ON docs(ref2) WHERE type='ticket';

-- Rights (Settings → Roles & Permissions): V see, C raise, E handle tickets, D helpdesk settings. Which tickets a person
-- sees follows the role and branch access (src/domain/helpdesk.ts). Only added where missing.
UPDATE settings SET data = json_insert(data,
  '$.helpdesk', json('{"Counsellor":"VC","Centre Administrator":"VCE","Admissions Head":"VC","Reception":"VC","Management":"VCED","System Administrator":"VCED"}'))
WHERE key = 'perms';
