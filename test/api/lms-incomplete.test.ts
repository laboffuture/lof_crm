// Incomplete LMS details (no student e-mail, no Track/Skills Lab line) no longer stop the enrolment wizard:
// the LMS order is held at delivery as "Not sent – missing …" until staff complete it.
import { describe, it, expect } from 'vitest';
import { setup, USERS } from '../helpers/app';

describe('enrolment check with incomplete LMS details', () => {
  it('lets the enrolment continue when the student e-mail and the Track line are missing', async () => {
    const t = await setup();
    await t.setCfg((cfg) => {
      cfg.integ.lms.on = true;
      cfg.lms.confirmed = true;
      cfg.lms.packages = { ROB: { 'Term (24 sessions)': { items: [] } } }; // mapped, but no Track yet
    });
    const r = await t.call('POST', '/api/v1/lms/enrolment-check', {
      token: await t.login(USERS.admin),
      headers: { 'x-lof-csrf': '1' },
      body: {
        branch: 'KRM',
        prog: 'ROB',
        pkg: 'Term (24 sessions)',
        student: {
          first: 'No',
          last: 'Email',
          email: '',
          dob: '2014-05-10',
          parents: [{ name: 'P', email: 'p.incomplete@example.com', mobile: '+971501234567' }],
        },
      },
    });
    expect(r.status, r.text).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  it('lets the enrolment continue when the package has no LMS mapping and codes are not confirmed', async () => {
    const t = await setup();
    await t.setCfg((cfg) => {
      cfg.integ.lms.on = true;
      cfg.lms.confirmed = false;
      cfg.lms.packages = {};
    });
    const r = await t.call('POST', '/api/v1/lms/enrolment-check', {
      token: await t.login(USERS.admin),
      headers: { 'x-lof-csrf': '1' },
      body: {
        branch: 'KRM',
        prog: 'ROB',
        pkg: 'Term (24 sessions)',
        student: { first: 'No', last: 'Mapping', email: 'no.mapping@example.com', dob: '2014-05-10', parents: [] },
      },
    });
    expect(r.status, r.text).toBe(200);
    expect(r.body.ok).toBe(true);
  });
});
