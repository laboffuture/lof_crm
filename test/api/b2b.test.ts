// B2B Engagement: accounts, nine-stage pipeline, quotations with Sales Head approval, communication log, day plan.
// Executives work only their own accounts; the Sales Head sees the team; the B2C team has no B2B access.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
const HEAD = USERS.khalid, // S11 → B2B Sales Head
  EXEC = USERS.layla, // S10 → B2B Sales Executive (Al Karama, UAE)
  EXEC2 = USERS.fatima; // S03 → B2B Sales Executive (Sports City, UAE)
beforeEach(async () => {
  t = await setup();
  const role = (id: string, r: string) =>
    t.sql("UPDATE docs SET data=json_set(data,'$.role',?), owner=? WHERE type='staff' AND id=?", r, r, id);
  await role('S11', 'B2B Sales Head');
  await role('S10', 'B2B Sales Executive');
  await role('S03', 'B2B Sales Executive');
});
const call = async (m: string, p: string, email: string, body?: any) =>
  t.call(m, '/api/v1/b2b' + p, { token: await t.login(email), body });
const lead = (over: any = {}) => ({
  name: 'Green Valley School',
  seg: 'School',
  tier: 'Key',
  country: 'UAE',
  city: 'Dubai',
  src: 'Referral',
  cn: 'Amal Hassan',
  cr: 'Principal',
  cph: '+971 50 555 9000',
  offer: 'In-school STEM programme',
  value: 120000,
  ...over,
});
async function newLead(email = EXEC, over: any = {}) {
  const r = await call('POST', '/accounts', email, lead(over));
  expect(r.status, r.text).toBe(201);
  const d = (await call('GET', '', email)).body;
  return { id: r.body.id as string, opp: d.opps.find((o: any) => o.acc === r.body.id) };
}

describe('B2B accounts and access', () => {
  it('an executive creates a lead (owned by them) that the Sales Head sees and another executive does not', async () => {
    const { id, opp } = await newLead();
    expect(opp).toMatchObject({ stage: 'Prospect', value: 120000, owner: 'S10' });
    expect((await doc(t, 'b2b_acc', id)).owner).toBe('S10');
    expect((await call('GET', '', HEAD)).body.acc.map((a: any) => a.id)).toContain(id);
    expect((await call('GET', '', EXEC2)).body.acc.map((a: any) => a.id)).not.toContain(id);
    expect((await call('PUT', '/accounts/' + id, EXEC2, lead({ name: 'X' }))).status).toBe(403);
    // the same organisation cannot be added twice
    expect((await call('POST', '/accounts', HEAD, lead())).status).toBe(409);
  });

  it('only the Sales Head reassigns; an executive cannot give the account away', async () => {
    const { id } = await newLead();
    await call('PUT', '/accounts/' + id, EXEC, lead({ owner: 'S03' }));
    expect((await doc(t, 'b2b_acc', id)).owner).toBe('S10');
    const r = await call('PUT', '/accounts/' + id, HEAD, lead({ owner: 'S03' }));
    expect(r.status, r.text).toBe(200);
    expect((await doc(t, 'b2b_acc', id)).owner).toBe('S03');
    expect((await call('GET', '', EXEC2)).body.acc.map((a: any) => a.id)).toContain(id);
  });

  it('the B2C team has no B2B access and the B2B team gets no families data', async () => {
    expect((await t.call('GET', '/api/v1/b2b', { token: await t.login(USERS.priya) })).status).toBe(403);
    const b = await t.call('GET', '/api/v1/bootstrap', { token: await t.login(EXEC) });
    expect(b.status).toBe(200);
    for (const k of ['leads', 'students', 'enr', 'pay']) expect(b.body.data[k], k).toEqual([]);
  });
});

describe('B2B pipeline and quotations', () => {
  it('needs a sent quotation before Negotiation, and a reason to lose', async () => {
    const { opp } = await newLead();
    expect((await call('POST', `/opps/${opp.id}/stage`, EXEC, { to: 'Discovery' })).status).toBe(200);
    expect((await call('POST', `/opps/${opp.id}/stage`, EXEC, { to: 'Negotiation' })).status).toBe(409);
    expect((await call('POST', `/opps/${opp.id}/stage`, EXEC, { to: 'Lost' })).status).toBe(400);
    expect((await call('POST', `/opps/${opp.id}/stage`, EXEC, { to: 'Lost', reason: 'Price too high' })).status).toBe(
      200,
    );
    expect((await doc(t, 'b2b_opp', opp.id)).stage).toBe('Lost');
  });

  it('a discount above the limit goes to the Sales Head; sent and accepted move the deal forward', async () => {
    const { opp } = await newLead();
    const q = await call('POST', '/quotes', EXEC, {
      opp: opp.id,
      lines: [{ item: 'R1', qty: 200, rate: 450 }],
      disc: 15,
      valid: 30,
      terms: '100% advance',
      submit: true,
    });
    expect(q.status, q.text).toBe(201);
    expect(q.body).toMatchObject({ id: 'QT-26-0001-v1', status: 'Pending approval' });
    const n = await t.sql<any>(
      "SELECT data FROM docs WHERE type='notification' AND json_extract(data,'$.text') LIKE '%QT-26-0001-v1%'",
    );
    expect(n).toHaveLength(1);
    expect((await call('POST', `/quotes/${q.body.id}/status`, EXEC, { to: 'Approved' })).status).toBe(403);
    expect((await call('POST', `/quotes/${q.body.id}/status`, HEAD, { to: 'Approved' })).status).toBe(200);
    expect((await call('POST', `/quotes/${q.body.id}/status`, EXEC, { to: 'Sent' })).status).toBe(200);
    expect((await doc(t, 'b2b_opp', opp.id)).stage).toBe('Proposal & Quotation');
    expect((await call('POST', `/quotes/${q.body.id}/status`, EXEC, { to: 'Accepted' })).status).toBe(200);
    const o = await doc(t, 'b2b_opp', opp.id);
    expect(o.stage).toBe('Agreement / PO');
    expect(o.value).toBe(76500); // 200 × 450 less 15%, before VAT
    const saved = await doc(t, 'b2b_quote', q.body.id);
    expect(saved).toMatchObject({ cur: 'INR', tax: 5, decidedBy: 'S11' }); // B2B is always in INR
  });

  it('a revision supersedes the earlier version', async () => {
    const { opp } = await newLead();
    const q = await call('POST', '/quotes', EXEC, {
      opp: opp.id,
      lines: [{ item: 'R5', qty: 100, rate: 75 }],
      disc: 5,
      submit: true,
    });
    expect(q.body.status).toBe('Approved');
    const r = await call('POST', '/quotes', EXEC, {
      rev: q.body.id,
      lines: [{ item: 'R5', qty: 120, rate: 70 }],
      disc: 0,
      submit: true,
    });
    expect(r.body.id).toBe('QT-26-0001-v2');
    expect((await doc(t, 'b2b_quote', q.body.id)).status).toBe('Superseded');
  });
});

describe('B2B communication log and day plan', () => {
  it('a follow-up goes into the owner’s day plan; marking it done adds to the log', async () => {
    const { id } = await newLead();
    const fu = new Date(Date.now() + 2 * 864e5).toISOString();
    const r = await call('POST', `/accounts/${id}/logs`, EXEC, {
      type: 'Client meeting',
      contact: 'Amal Hassan',
      mode: 'In person',
      outcome: 'Asked for proposal',
      text: 'Discussed the programme for grades 4 to 8.',
      fu,
      next: 'Send the quotation',
    });
    expect(r.status, r.text).toBe(200);
    const d = (await call('GET', '', EXEC)).body;
    expect(d.acts.filter((a: any) => a.acc === id)).toHaveLength(1);
    const p = d.plans.find((x: any) => x.acc === id);
    expect(p).toMatchObject({ by: 'S10', status: 'Planned', purpose: 'Send the quotation' });
    // only the owner closes it
    expect((await call('PUT', '/plans/' + p.id, HEAD, { status: 'Done', result: 'ok' })).status).toBe(403);
    expect(
      (await call('PUT', '/plans/' + p.id, EXEC, { status: 'Done', result: 'Quotation sent by e-mail' })).status,
    ).toBe(200);
    expect((await call('GET', '', EXEC)).body.acts.filter((a: any) => a.acc === id)).toHaveLength(2);
    // a rescheduled activity gets a new plan entry
    const today = new Date(Date.now() + 4 * 36e5).toISOString().slice(0, 10);
    const n = await call('POST', '/plans', EXEC, {
      acc: id,
      date: today,
      time: '10:00',
      type: 'Call',
      purpose: 'Check decision',
    });
    expect(n.status, n.text).toBe(201);
    const later = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
    expect(
      (await call('PUT', '/plans/' + n.body.id, EXEC, { status: 'Rescheduled', result: 'Principal away', date: later }))
        .status,
    ).toBe(200);
    expect(
      (await call('GET', '', EXEC)).body.plans.filter((x: any) => x.date === later && x.status === 'Planned'),
    ).toHaveLength(1);
  });
});

describe('B2B setup', () => {
  it('the Sales Head sets the discount limit and targets; executives cannot', async () => {
    expect((await call('PUT', '/setup', EXEC, { limit: 20 })).status).toBe(403);
    const r = await call('PUT', '/setup', HEAD, { limit: 20, targets: { S10: 450000 } });
    expect(r.status, r.text).toBe(200);
    const d = (await call('GET', '', HEAD)).body;
    expect(d.cfg.limit).toBe(20);
    expect(d.team.find((x: any) => x.id === 'S10').target).toBe(450000);
  });

  it('offerings are a master: add, rename, re-price in INR and switch off; only active ones can be quoted', async () => {
    const get = async () => (await call('GET', '', HEAD)).body.cfg.items;
    expect((await get()).every((i: any) => i.inr > 0 && i.aed === undefined && i.active === true)).toBe(true);
    // add
    expect(
      (await call('PUT', '/setup', EXEC, { items: [{ name: 'Robotics kit', unit: 'kit', inr: 2500 }] })).status,
    ).toBe(403);
    const add = await call('PUT', '/setup', HEAD, { items: [{ name: 'Robotics kit', unit: 'kit', inr: 2500 }] });
    expect(add.status, add.text).toBe(200);
    const kit = (await get()).find((i: any) => i.name === 'Robotics kit');
    expect(kit).toMatchObject({ id: 'R8', unit: 'kit', inr: 2500, active: true });
    expect((await call('PUT', '/setup', HEAD, { items: [{ name: 'robotics KIT', unit: 'x', inr: 1 }] })).status).toBe(
      409,
    );
    expect((await call('PUT', '/setup', HEAD, { items: [{ name: 'No rate', unit: 'day' }] })).status).toBe(400);
    // rename and re-price
    expect(
      (await call('PUT', '/setup', HEAD, { items: [{ id: 'R8', name: 'Robotics starter kit', inr: 2750 }] })).status,
    ).toBe(200);
    expect((await get()).find((i: any) => i.id === 'R8')).toMatchObject({ name: 'Robotics starter kit', inr: 2750 });
    // quote it, then switch it off: new quotations cannot use it, the existing draft keeps it
    const { opp } = await newLead();
    const q = await call('POST', '/quotes', EXEC, {
      opp: opp.id,
      lines: [{ item: 'R8', qty: 10, rate: 2750 }],
      disc: 0,
    });
    expect(q.status, q.text).toBe(201);
    expect((await call('PUT', '/setup', HEAD, { items: [{ id: 'R8', active: false }] })).status).toBe(200);
    const off = await call('POST', '/quotes', EXEC, {
      opp: opp.id,
      lines: [{ item: 'R8', qty: 1, rate: 2750 }],
      disc: 0,
    });
    expect(off.status).toBe(400);
    const keep = await call('POST', '/quotes', EXEC, {
      edit: q.body.id,
      lines: [{ item: 'R8', qty: 12, rate: 2750 }],
      disc: 0,
    });
    expect(keep.status, keep.text).toBe(201);
    // at least one offering stays active
    const all = (await get()).map((i: any) => ({ id: i.id, active: false }));
    expect((await call('PUT', '/setup', HEAD, { items: all })).status).toBe(400);
  });
});

describe('B2B is locked to Management, the System Administrator and the B2B team', () => {
  it('a B2B right ticked for another role has no effect, and saving the matrix clears it', async () => {
    await t.sql(
      "UPDATE settings SET data=json_set(data,'$.b2b.Reception','VCEA','$.b2b.\"Admissions Head\"','V') WHERE key='perms'",
    );
    expect((await t.call('GET', '/api/v1/b2b', { token: await t.login(USERS.nadia) })).status).toBe(403); // Admissions Head
    const admin = await t.login(USERS.admin);
    const perms = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='perms'"))[0].data);
    perms.reports.Reception = 'V'; // any real change, so the matrix is saved
    const r = await t.call('PUT', '/api/v1/sync', {
      token: admin,
      body: { changes: [], settings: [{ key: 'perms', doc: perms }] },
    });
    expect(r.status, r.text).toBe(200);
    const saved = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='perms'"))[0].data);
    expect(saved.b2b.Reception).toBe('');
    expect(saved.b2b['Admissions Head']).toBe('');
    expect(saved.b2b.Management).toBe('V');
    expect((await t.call('GET', '/api/v1/b2b', { token: await t.login(USERS.khalid) })).status).toBe(200); // B2B Sales Head
    expect((await t.call('GET', '/api/v1/b2b', { token: admin })).status).toBe(200);
  });
});

describe('B2B team and the Helpdesk', () => {
  it('the Sales Head and executives can open the Helpdesk and raise tickets', async () => {
    for (const email of [HEAD, EXEC]) {
      const r = await t.call('GET', '/api/v1/helpdesk', { token: await t.login(email) });
      expect(r.status, r.text.slice(0, 200)).toBe(200);
    }
    const perms = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='perms'"))[0].data);
    expect(perms.helpdesk['B2B Sales Head']).toBe('VC');
    expect(perms.helpdesk['B2B Sales Executive']).toBe('VC');
  });
});
