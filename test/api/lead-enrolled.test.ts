// Lead category "Enrolled": set by the server once the student is enrolled and paid (paid in full, or the first
// instalment of an instalment plan), taken back when a cancelled payment leaves the enrolment unpaid.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';
import { Repo } from '../../src/lib/db';
import { enrolmentPaid, recordPayment } from '../../src/domain/core';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});

/** A seeded enrolment that came from a lead (through an opportunity), with its payments. */
async function enrolledLead() {
  const rows = await t.sql<any>(
    "SELECT e.data AS e, o.data AS o FROM docs e JOIN docs o ON o.type='opp' AND o.id=e.ref2 WHERE e.type='enrollment' AND e.is_test=0",
  );
  for (const r of rows) {
    const e = JSON.parse(r.e),
      o = JSON.parse(r.o);
    const pays = (await t.sql<any>("SELECT data FROM docs WHERE type='payment' AND ref1=?", e.id))
      .map((x) => JSON.parse(x.data))
      .filter((p) => p.status !== 'Cancelled');
    if (o.lead && pays.length && enrolmentPaid(e) && e.status !== 'Withdrawn') return { e, lead: o.lead, pays };
  }
  throw new Error('no paid enrolment from a lead in the seed');
}
const cancel = async (id: string) =>
  t.call('POST', `/api/v1/payments/${id}/cancel`, {
    token: await t.login(USERS.admin),
    body: { parentAware: 'Yes', reason: 'Wrong amount taken at the desk', confirm: true },
  });

describe('lead category Enrolled', () => {
  it('counts as paid in full, or with the first instalment of a plan paid', () => {
    expect(enrolmentPaid({ payStatus: 'Paid' })).toBe(true);
    expect(enrolmentPaid({ payStatus: 'Partially paid', paid: 500, sched: [{ amt: 500 }, { amt: 500 }] })).toBe(true);
    expect(enrolmentPaid({ payStatus: 'Partially paid', paid: 400, sched: [{ amt: 500 }, { amt: 500 }] })).toBe(false);
    expect(enrolmentPaid({ payStatus: 'Partially paid', paid: 400, sched: [{ amt: 1000 }] })).toBe(false);
    expect(enrolmentPaid({ payStatus: 'Unpaid', paid: 0 })).toBe(false);
  });

  it('is given to leads already enrolled and paid, and follows cancelled and new payments', async () => {
    const { e, lead, pays } = await enrolledLead();
    const before = await doc(t, 'lead', lead);
    expect(before.cat).toBe('Enrolled');
    expect(before.origCat).not.toBe('Enrolled');

    for (const p of pays) expect((await cancel(p.id)).status).toBe(200);
    const back = await doc(t, 'lead', lead);
    expect(back.cat).toBe(before.origCat || 'Warm');

    const fresh = await doc(t, 'enrollment', e.id);
    await recordPayment(new Repo(t.env.DB, 'Test'), {
      enr: e.id,
      amt: Math.round((fresh.total - fresh.paid) * 100) / 100,
      method: 'Cash',
      by: 'S01',
    } as any);
    const again = await doc(t, 'lead', lead);
    expect(again.cat).toBe('Enrolled');
    expect(again.origCat).toBe(back.cat);
    expect(again.events.at(-1).text).toMatch(/Category Enrolled/);
  });

  it('cannot be chosen by hand', async () => {
    const [row] = await t.sql<any>(
      "SELECT data FROM docs WHERE type='lead' AND is_test=0 AND json_extract(data,'$.status')='Open' LIMIT 1",
    );
    const l = JSON.parse(row.data);
    const r = await t.call('PUT', '/api/v1/sync', {
      token: await t.login(USERS.admin),
      body: { changes: [{ coll: 'leads', id: l.id, op: 'upsert', doc: { ...l, cat: 'Enrolled' }, base: l }] },
    });
    expect(JSON.stringify(r.body)).toMatch(/set automatically/);
    expect((await doc(t, 'lead', l.id)).cat).toBe(l.cat);
  });
});
