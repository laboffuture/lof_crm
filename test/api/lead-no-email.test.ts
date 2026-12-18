// E-mail is optional on a lead. Without an address the automatic welcome e-mail is skipped with a plain note,
// instead of being queued and then failing with "No e-mail address on lead".
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});
const make = async (n: number, email?: string) => {
  const priya = await doc(t, 'staff', 'S01');
  const r = await t.call('POST', '/api/v1/leads', {
    token: await t.login(USERS.admin),
    body: {
      student: `Mail Kid ${n}`,
      parent: `Mail Parent ${n}`,
      phone: `+971 55 88800${n}0`,
      branch: 'KRM',
      prog: priya.programs[0],
      src: 'Website',
      wa: true,
      em: true,
      ...(email ? { email } : {}),
    },
  });
  expect(r.status, r.text).toBe(201);
  return r.body.lead;
};
const mails = (lead: string) =>
  t.sql<any>("SELECT data FROM docs WHERE type='comm' AND ref1=? AND json_extract(data,'$.ch')='Email'", lead);

describe('welcome e-mail on a new lead', () => {
  it('is skipped with a note when the lead has no e-mail address', async () => {
    const l = await make(1);
    expect(await mails(l.id)).toHaveLength(0);
    const events = (await doc(t, 'lead', l.id)).events.map((e: any) => e.text);
    expect(events).toContain('Email "Enquiry confirmation" not sent – the lead has no e-mail address');
    expect(events.some((x: string) => /failed/i.test(x))).toBe(false);
  });

  it('is still queued when the lead has an e-mail address', async () => {
    const l = await make(2, 'parent2@example.com');
    const m = await mails(l.id);
    expect(m).toHaveLength(1);
    expect(JSON.parse(m[0].data).tpl).toBe('Enquiry confirmation');
  });
});
