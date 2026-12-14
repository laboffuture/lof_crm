// Payment link shared from an opportunity (30% / 70% stages): the enrolment form is filled in when the link is
// shared, nothing is enrolled until the parent pays, and the payment enrols the student automatically.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupEasebuzz, useInrFixtures, USERS, doc } from '../helpers/app';
import { calcFee, feeFor } from '../../src/domain/core';

let t: Awaited<ReturnType<typeof setupEasebuzz>>;
beforeEach(async () => { t = await setupEasebuzz(); await useInrFixtures(t, 'KRM'); });
afterEach(() => vi.unstubAllGlobals());
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });

async function openOpp(stage: string) {
  const opps = (await t.sql<any>("SELECT data FROM docs WHERE type='opp'")).map((r) => JSON.parse(r.data));
  const o = opps.find((x) => x.stage === stage && x.branch === 'KRM');
  expect(o, `a ${stage} opportunity at Al Karama in the seed`).toBeTruthy();
  return o;
}

/** The changes the enrolment form produces for this opportunity. */
async function linkForm(o: any, term: string, n = 701, existingStudent?: { id: string }, selection: { branch: string; prog: string; pkg: string } = o) {
  const fees = (await t.sql<any>("SELECT data FROM docs WHERE type='fee'")).map((r) => JSON.parse(r.data));
  const fee = feeFor(fees, selection.prog, selection.branch, selection.pkg, today());
  const c = calcFee(fee, null, !existingStudent, await doc(t, 'branch', selection.branch));
  const s = existingStudent || { id: `LOF-26-000${n}`, first: 'Tara', last: 'Joseph', dob: '2014-02-02', branch: selection.branch, fam: `FAM-26-0${n}`, parents: [{ name: 'Joe Joseph', rel: 'Father', email: 'joe@example.com', mobile: '+971 50 111 3333' }], status: 'Active', comm: [] };
  const e = { id: `EN-26-0${n}`, stu: s.id, prog: selection.prog, branch: selection.branch, pkg: fee.pkg, date: today(), status: 'Active', cur: fee.cur, total: c.total, discInfo: null, term, opp: o.id };
  const m = { id: `MS-${n}`, enr: e.id, stu: s.id, op: 'enrol' };
  const od = { ...o, stage: 'Enrolled', stu: s.id, next: '', decision: 'Accepted', hist: [...(o.hist || []), { at: new Date().toISOString(), by: 'Priya', text: `Enrolled – ${s.id} / ${e.id}` }] };
  const lead = JSON.parse((await t.sql<any>("SELECT data FROM docs WHERE type='lead' AND id=?", o.lead))[0].data);
  const ld = { ...lead, events: [...(lead.events || []), { at: new Date().toISOString(), type: 'sys', text: `Enrolled as ${s.id} (${e.id})`, by: 'Priya' }] };
  const changes = [
    { coll: 'leads', id: lead.id, op: 'upsert', doc: ld, base: lead },
    { coll: 'opps', id: o.id, op: 'upsert', doc: od, base: o },
    ...(existingStudent ? [] : [{ coll: 'students', id: s.id, op: 'upsert', doc: s }]),
    { coll: 'enr', id: e.id, op: 'upsert', doc: e },
    { coll: 'ms', id: m.id, op: 'upsert', doc: m },
  ];
  return { changes, total: c.total, s, e };
}
const share = async (email: string, oppId: string, body: any) => t.call('POST', `/api/v1/opps/${oppId}/payment-link`, { token: await t.login(email), body });
const pay = (linkId: string) => t.pay(linkId);
const preflight = async (email: string, o: any, student: { studentId: string } | { student: unknown }, selection = o) =>
  t.call('POST', '/api/v1/lms/enrolment-check', {
    token: await t.login(email), body: { branch: selection.branch, prog: selection.prog, pkg: selection.pkg, opportunityId: o.id, ...student },
  });

describe('production walk-in payment link', () => {
  async function walkInForm(term = 'PT3') {
    const form = await linkForm(await openOpp('Opportunity'), term, 711);
    delete form.e.opp;
    return { ...form, changes: form.changes.filter((change) => !['opps', 'leads'].includes(change.coll)) };
  }

  it('keeps the student in the draft, lists and shares the link, and enrols once after confirmed payment', async () => {
    t.env.APP_ENV = 'production';
    const form = await walkInForm();
    const token = await t.login(USERS.admin);
    const create = (origin: string, browserHeaders?: Record<string, string>) => t.call('POST', '/api/v1/payments/walk-in-link', {
      token, headers: { Origin: origin, ...browserHeaders }, body: { changes: form.changes },
    });
    const mismatched = await create('http://localhost:8787');
    expect(mismatched.status).toBe(409);
    expect(mismatched.body.error).toContain(t.env.APP_BASE_URL);
    const logs = await t.call('GET', '/api/v1/testing/logs?ok=0', { token });
    expect(logs.status).toBe(200);
    const [log] = logs.body.items;
    expect(log).toMatchObject({ integration: 'checkout', operation: 'checkout.origin-mismatch', status: 409 });
    const detail = await t.call('GET', `/api/v1/testing/logs/${log.id}`, { token });
    expect(detail.status).toBe(200);
    expect(JSON.parse(detail.body.request)).toEqual({ expected: t.env.APP_BASE_URL, received: ['http://localhost:8787'] });
    const proxyOrigin = t.env.APP_BASE_URL.replace(/^https:/, 'http:');
    const browserHeaders = { 'Sec-Fetch-Site': 'same-origin', Referer: t.env.APP_BASE_URL + '/' };
    expect((await create(proxyOrigin)).status).toBe(409);
    expect((await create(proxyOrigin, { ...browserHeaders, Referer: proxyOrigin + '/' })).status).toBe(409);
    expect((await create('http://localhost:8787', browserHeaders)).status).toBe(409);
    expect(await t.sql('SELECT id FROM payment_links WHERE enrollment_id=?', form.e.id)).toHaveLength(0);
    const [first, retry] = await Promise.all([
      create(proxyOrigin, { ...browserHeaders, Referer: proxyOrigin + '/', 'X-Forwarded-Proto': 'https' }),
      create(`${t.env.APP_BASE_URL}, ${proxyOrigin}`, browserHeaders),
    ]);
    expect(first.status).toBe(201);
    expect(retry.status).toBe(201);
    expect(first.body).toMatchObject({ id: retry.body.id, kind: 'walk-in', sandbox: false, enrollmentId: form.e.id });
    expect(first.body.amount).toBeCloseTo(form.total * 0.4, 2);
    expect(await t.sql('SELECT id FROM payment_links WHERE enrollment_id=?', form.e.id)).toHaveLength(1);
    expect(await doc(t, 'enrollment', form.e.id)).toBeNull();

    const list = await t.call('GET', '/api/v1/payments/link-list?q=Tara%20Joseph', { token });
    expect(list.body.items).toEqual([expect.objectContaining({ id: first.body.id, student: 'Tara Joseph', branch: 'KRM', opp: null })]);
    const send = await t.call('POST', `/api/v1/payments/links/${first.body.id}/send`, { token, body: { channel: 'Email' } });
    expect(send.status).toBe(200);
    expect(await doc(t, 'student', form.s.id)).toBeNull();

    expect((await pay(first.body.id)).body).toMatchObject({ ok: true, status: 'paid' });
    expect(await doc(t, 'student', form.s.id)).toMatchObject({ first: 'Tara', last: 'Joseph' });
    expect(await doc(t, 'enrollment', form.e.id)).toMatchObject({ payStatus: 'Partially paid', paid: first.body.amount });
    await pay(first.body.id);
    expect(await t.sql("SELECT id FROM docs WHERE type='payment' AND ref1=?", form.e.id)).toHaveLength(1);
  });

  it('rejects unsupported amounts, users outside the branch and the sandbox gateway', async () => {
    const form = await walkInForm();
    const token = await t.login(USERS.admin);
    const create = (body: object, auth = token) => t.call('POST', '/api/v1/payments/walk-in-link', { token: auth, body });
    expect((await create({ changes: form.changes, amount: form.total + 1 })).status).toBe(422);
    expect((await create({ changes: form.changes }, await t.login(USERS.fatima))).status).toBe(403);
    t.env.EASEBUZZ_ENV = 'test';
    expect((await create({ changes: form.changes })).status).toBe(422);
    expect(await t.sql('SELECT id FROM payment_links WHERE enrollment_id=?', form.e.id)).toHaveLength(0);
  });
});

describe('payment link from an opportunity', () => {
  it('at the 30% stage: shares the first instalment, enrols nobody until the parent pays, then enrols once', async () => {
    const o = await openOpp('Opportunity');
    const f = await linkForm(o, 'PT3');
    const r = await share(USERS.priya, o.id, { changes: f.changes, amount: Math.round(f.total * 40) / 100 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ opp: o.id, enrollment: f.e.id, full: false });
    expect(r.body.amount).toBeCloseTo(f.total * 0.4, 2);
    // nothing is enrolled yet
    expect(await doc(t, 'student', f.s.id)).toBeNull();
    expect(await doc(t, 'enrollment', f.e.id)).toBeNull();
    expect((await doc(t, 'opp', o.id)).stage).toBe('Opportunity');
    const list = await t.call('GET', `/api/v1/opps/${o.id}/payment-links`, { token: await t.login(USERS.priya) });
    expect(list.body.items.map((x: any) => x.status)).toEqual(['created']);

    await t.call('GET', `/webhooks/pay/return?link=${r.body.id}&mock=1`);
    expect(await doc(t, 'enrollment', f.e.id)).toBeNull();
    expect((await pay(r.body.id)).body).toMatchObject({ ok: true, status: 'paid' });
    const e = await doc(t, 'enrollment', f.e.id);
    expect(e).toMatchObject({ status: 'Active', opp: o.id, term: 'PT3', payStatus: 'Partially paid', date: today() });
    expect(e.paid).toBeCloseTo(r.body.amount, 2);
    expect(e.sched.map((x: any) => x.pct)).toEqual([40, 30, 30]);
    expect((await doc(t, 'student', f.s.id)).parents[0].email).toBe('joe@example.com');
    const opp = await doc(t, 'opp', o.id);
    expect(opp).toMatchObject({ stage: 'Enrolled', stu: f.s.id, decision: 'Accepted' });
    expect(opp.hist.some((h: any) => /Payment link .* shared/.test(h.text))).toBe(true); // link history kept after enrolment
    expect(await doc(t, 'moodle_sync', 'MS-701')).toMatchObject({ op: 'enrol', enr: f.e.id });
    const pays = (await t.sql<any>("SELECT data FROM docs WHERE type='payment' AND ref1=?", f.e.id)).map((x) => JSON.parse(x.data));
    expect(pays).toHaveLength(1);
    expect(pays[0].gateway.link).toBe(r.body.id);
    // the parent coming back to the page does not enrol or charge twice
    await pay(r.body.id);
    expect((await t.sql("SELECT id FROM docs WHERE type='payment' AND ref1=?", f.e.id)).length).toBe(1);
    expect((await t.sql("SELECT id FROM docs WHERE type='enrollment' AND json_extract(data,'$.opp')=?", o.id)).length).toBe(1);
  });

  it('at the 70% stage: the full fee pays the enrolment in full', async () => {
    const o = await openOpp('Admission Decision');
    const f = await linkForm(o, 'PT1', 702);
    const r = await share(USERS.hassan, o.id, { changes: f.changes, amount: f.total });
    expect(r.status).toBe(201);
    expect(r.body.full).toBe(true);
    await pay(r.body.id);
    expect(await doc(t, 'enrollment', f.e.id)).toMatchObject({ payStatus: 'Paid', status: 'Active' });
    expect((await doc(t, 'opp', o.id)).stage).toBe('Enrolled');
  });

  it('confirms an Easebuzz sandbox payment for a linked opportunity on UAT', async () => {
    t = await setupEasebuzz('test');
    t.env.APP_ENV = 'staging';
    await useInrFixtures(t, 'KRM');
    const o = await openOpp('Opportunity');
    const f = await linkForm(o, 'PT1');
    const checked = await preflight(USERS.priya, o, { student: f.s });
    expect(checked.status, checked.text).toBe(200);
    const r = await share(USERS.priya, o.id, { changes: f.changes });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ opp: o.id, sandbox: true });
    expect(await doc(t, 'enrollment', f.e.id)).toBeNull();

    const result = await pay(r.body.id);
    expect(result.status).toBe(200);
    expect(result.body.status).toBe('paid');
    expect(await doc(t, 'enrollment', f.e.id)).toMatchObject({ opp: o.id, payStatus: 'Paid' });
    const student = await doc(t, 'student', f.s.id);
    expect(student.parents[0].id).toMatch(/^PAR-/);
    expect(student.parents[0].id).not.toBe(student.fam);
    const preview = await t.call('GET', '/api/v1/lms/preview/' + f.e.id, { token: await t.login(USERS.admin) });
    expect(preview.body.enrol.parent_id).toBe(student.parents[0].id);
    expect((await doc(t, 'opp', o.id)).stage).toBe('Enrolled');
  });

  it('reuses the existing student ID without charging registration when paying from an opportunity', async () => {
    t = await setupEasebuzz('test');
    await useInrFixtures(t, 'KRM');
    const o = await openOpp('Admission Decision');
    const [{ data }] = await t.sql<{ data: string }>("SELECT data FROM docs WHERE type='student' AND branch=? AND status='Active' LIMIT 1", o.branch);
    const student = JSON.parse(data);
    const f = await linkForm(o, 'PT3', 704, student);
    const countStudents = async () => (await t.sql("SELECT id FROM docs WHERE type='student'")).length;
    const before = await countStudents();
    const checked = await preflight(USERS.hassan, o, { studentId: student.id });
    expect(checked.status, checked.text).toBe(200);
    const r = await share(USERS.hassan, o.id, { changes: f.changes });
    expect(r.status, r.text).toBe(201);
    expect(await doc(t, 'enrollment', f.e.id)).toBeNull();

    expect((await pay(r.body.id)).body).toMatchObject({ status: 'paid' });
    expect(await doc(t, 'enrollment', f.e.id)).toMatchObject({ stu: student.id, opp: o.id, newStu: false, reg: 0, payStatus: 'Partially paid' });
    expect(await doc(t, 'student', student.id)).toEqual(student);
    expect(await countStudents()).toBe(before);
  });

  it('allows an admin to enrol at a different branch through a payment link when both branches are in scope', async () => {
    t = await setupEasebuzz('test');
    const o = await openOpp('Opportunity');
    const selection = { branch: 'BLR', prog: 'ROB', pkg: 'Term (24 sessions)' };
    const f = await linkForm(o, 'PT1', 705, undefined, selection);
    const student = { student: f.s };
    expect((await preflight(USERS.hassan, o, student, selection)).status).toBe(403);
    expect((await preflight(USERS.fatima, o, student, { ...selection, branch: 'SPC' })).status).toBe(403);
    const checked = await preflight(USERS.admin, o, student, selection);
    expect(checked.status, checked.text).toBe(200);

    const link = await share(USERS.admin, o.id, { changes: f.changes });
    expect(link.status, link.text).toBe(201);
    expect(link.body).toMatchObject({ amount: f.total, sandbox: true });
    expect((await pay(link.body.id)).body).toMatchObject({ status: 'paid' });
    expect(await doc(t, 'enrollment', f.e.id)).toMatchObject({ ...selection, opp: o.id, payStatus: 'Paid' });
    expect(await doc(t, 'opp', o.id)).toMatchObject({ branch: o.branch, prog: o.prog, stage: 'Enrolled' });
  });

  it('takes a newly created lead through conversion, checkout and enrolment', async () => {
    t = await setupEasebuzz('test');
    await useInrFixtures(t, 'KRM');
    const sample = await openOpp('Opportunity');
    const token = await t.login(USERS.hassan);
    const response = await t.call('POST', '/api/v1/leads', { token, body: {
      branch: sample.branch, prog: sample.prog, src: 'Walk-in', student: 'Tara Joseph', parent: 'Joe Joseph',
      phone: '+971 50 333 7621', email: 'lead-checkout@example.com', dob: '2014-02-02',
    } });
    expect(response.status, response.text).toBe(201);
    const lead = response.body.lead;
    const put = (changes: unknown[]) => t.call('PUT', '/api/v1/sync', { token, body: { changes } });
    const qualified = { ...lead, stage: 'Qualified' };
    const qualification = await put([{ coll: 'leads', id: lead.id, op: 'upsert', doc: qualified, base: lead }]);
    expect(qualification.status, qualification.text).toBe(200);
    const o = {
      id: 'OP-26-0701', lead: lead.id, student: lead.student, parent: lead.parent, branch: lead.branch,
      prog: lead.prog, pkg: sample.pkg, exp: today(), next: 'Send fee breakdown', hist: [],
    };
    const converted = await put([
      { coll: 'opps', id: o.id, op: 'upsert', doc: o },
      { coll: 'leads', id: lead.id, op: 'upsert', doc: { ...qualified, status: 'Converted', stage: 'Opportunity' }, base: qualified },
    ]);
    expect(converted.status, converted.text).toBe(200);
    const opportunity = await doc(t, 'opp', o.id);
    expect(opportunity).toMatchObject({ lead: lead.id, stage: 'Opportunity' });
    expect(await doc(t, 'lead', lead.id)).toMatchObject({ status: 'Converted', stage: 'Opportunity' });
    const f = await linkForm(opportunity, 'PT1');
    const link = await share(USERS.hassan, o.id, { changes: f.changes });
    expect(link.status, link.text).toBe(201);
    expect((await pay(link.body.id)).body).toMatchObject({ status: 'paid' });
    expect(await doc(t, 'opp', o.id)).toMatchObject({ stage: 'Enrolled', stu: f.s.id });
    expect(await doc(t, 'enrollment', f.e.id)).toMatchObject({ opp: o.id, stu: f.s.id, newStu: true, payStatus: 'Paid' });
  });

  it('checks the form when the link is shared', async () => {
    const o = await openOpp('Opportunity');
    const f = await linkForm(o, 'PT3');
    f.changes.find((c) => c.coll === 'enr')!.doc.total = 1; // tampered fee
    const r = await share(USERS.priya, o.id, { changes: f.changes });
    expect(r.status).toBe(422);
    expect(r.body.error).toMatch(/Fee mismatch/);
    expect(await t.sql('SELECT id FROM payment_links WHERE opp_id=?', o.id)).toHaveLength(0);
    const g = await linkForm(o, 'PT3');
    expect((await share(USERS.priya, o.id, { changes: g.changes, amount: g.total + 1 })).status).toBe(422);
    expect((await share(USERS.priya, o.id, { changes: g.changes.filter((c) => c.coll !== 'enr') })).status).toBe(422);
  });

  it('only staff who work on opportunities, enrolments or payments can share, inside their branches', async () => {
    const o = await openOpp('Opportunity');
    const f = await linkForm(o, 'PT3');
    expect((await share(USERS.khalid, o.id, { changes: f.changes })).status).toBe(403); // Management: view only
    expect((await share(USERS.fatima, o.id, { changes: f.changes })).status).toBe(403); // Sports City counsellor
  });

  it('asks the centre to finish by hand when the opportunity was lost before the parent paid', async () => {
    const o = await openOpp('Opportunity');
    const f = await linkForm(o, 'PT3');
    const r = await share(USERS.priya, o.id, { changes: f.changes });
    expect(r.status).toBe(201);
    await t.d1.prepare("UPDATE docs SET data=json_set(data,'$.stage','Lost') WHERE type='opp' AND id=?").bind(o.id).run();
    await pay(r.body.id);
    expect(await doc(t, 'enrollment', f.e.id)).toBeNull();
    const link = (await t.sql<any>('SELECT status, apply_error FROM payment_links WHERE id=?', r.body.id))[0];
    expect(link.status).toBe('paid');
    expect(link.apply_error).toMatch(/lost/);
    const n = await t.sql<any>("SELECT data FROM docs WHERE type='notification' AND json_extract(data,'$.text') LIKE ?", `%${r.body.id}%could not be enrolled%`);
    expect(n).toHaveLength(1);
  });

  it('a newer link replaces the open one, and the open link can be sent to the parent', async () => {
    const o = await openOpp('Opportunity');
    const a = await share(USERS.priya, o.id, { changes: (await linkForm(o, 'PT3')).changes });
    const b = await share(USERS.priya, o.id, { changes: (await linkForm(o, 'PT1', 703)).changes });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    const rows = await t.sql<any>('SELECT id,status FROM payment_links WHERE opp_id=?', o.id);
    expect(Object.fromEntries(rows.map((x: any) => [x.id, x.status]))).toEqual({ [a.body.id]: 'replaced', [b.body.id]: 'created' });
    const send = await t.call('POST', `/api/v1/payments/links/${b.body.id}/send`, { token: await t.login(USERS.priya), body: { channel: 'Email' } });
    expect(send.status).toBe(200);
    expect(await doc(t, 'comm', send.body.commId)).toMatchObject({
      ch: 'Email', text: expect.stringContaining(b.body.url),
    });
  });
});

describe('payment link validity', () => {
  const open = (id: string) => t.call('GET', `/webhooks/pay/l/${id}`);
  const collectLink = async (enr = 'EN-26-0002') => (await t.call('POST', '/api/v1/payments/links', { token: await t.login(USERS.admin), body: { enrollmentId: enr } })).body;

  it('forwards to the gateway while open, then says "Payment already done" once paid', async () => {
    const l = await collectLink();
    expect(l.url).toMatch(new RegExp(`/webhooks/pay/l/${l.id}$`));
    const first = await open(l.id);
    expect(first.status).toBe(302);
    await t.pay(l.id); // the parent pays
    const again = await open(l.id);
    expect(again.status).toBe(200);
    expect(again.text).toContain('Payment already done');
  });

  it('expires 24 hours after it was shared', async () => {
    const l = await collectLink();
    const row = (await t.sql<any>('SELECT expires_at, kind FROM payment_links WHERE id=?', l.id))[0];
    expect(row.kind).toBe('collect');
    expect(Date.parse(row.expires_at) - Date.now()).toBeGreaterThan(23.9 * 36e5);
    expect(Date.parse(row.expires_at) - Date.now()).toBeLessThan(24.1 * 36e5);
    await t.sql("UPDATE payment_links SET expires_at='2020-01-01T00:00:00.000Z' WHERE id=?", l.id);
    const r = await open(l.id);
    expect(r.text).toContain('Payment link expired');
    expect((await t.sql<any>('SELECT status FROM payment_links WHERE id=?', l.id))[0].status).toBe('expired');
    const send = await t.call('POST', `/api/v1/payments/links/${l.id}/send`, { token: await t.login(USERS.admin), body: { channel: 'Email' } });
    expect(send.status).toBe(409);
    expect(send.body.error).toMatch(/expired/);
  });

  it('expired links are closed by the background job too', async () => {
    const l = await collectLink();
    await t.sql("UPDATE payment_links SET expires_at='2020-01-01T00:00:00.000Z' WHERE id=?", l.id);
    const { cron } = await import('../../src/jobs');
    await cron(t.env, () => {});
    expect((await t.sql<any>('SELECT status FROM payment_links WHERE id=?', l.id))[0].status).toBe('expired');
  });

  it('instalment reminders carry a link with no time limit that stays open until the next reminder', async () => {
    const { reminderLink } = await import('../../src/domain/workflows');
    const { Repo } = await import('../../src/lib/db');
    const repo = new Repo(t.env.DB, 'Email automation');
    const a = await reminderLink(t.env, repo, 'EN-26-0002', 100);
    const rowA = (await t.sql<any>('SELECT expires_at, kind, status FROM payment_links WHERE id=?', a.id))[0];
    expect(rowA).toMatchObject({ expires_at: null, kind: 'reminder', status: 'created' });
    expect((await open(a.id)).status).toBe(302); // still open, days later
    const b = await reminderLink(t.env, repo, 'EN-26-0002', 100); // the next reminder goes out
    expect((await t.sql<any>('SELECT status FROM payment_links WHERE id=?', a.id))[0].status).toBe('replaced');
    const old = await open(a.id);
    expect(old.text).toContain('Payment link expired');
    expect(old.text).toContain('newer link');
    expect((await open(b.id)).status).toBe(302);
  });
});
