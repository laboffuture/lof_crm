// Payments → Payment links: who each link went to, who created / sent it, and whether the parent paid.
// Counsellors see only their own links.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { doc, setupEasebuzz, stubFetch, useInrFixtures, USERS } from '../helpers/app';
import { calcFee, feeFor } from '../../src/domain/core';

let t: Awaited<ReturnType<typeof setupEasebuzz>>;
beforeEach(async () => { t = await setupEasebuzz(); await useInrFixtures(t, 'KRM'); });
afterEach(() => vi.unstubAllGlobals());
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });
const list = async (email: string, query = '') => t.call('GET', '/api/v1/payments/link-list' + query, { token: await t.login(email) });

/** An opportunity payment link shared by `email` (same form the screen sends). */
async function oppLink(email: string, n: number) {
  const o = (await t.sql<any>("SELECT data FROM docs WHERE type='opp'")).map((r) => JSON.parse(r.data)).find((x) => x.stage === 'Opportunity' && x.branch === 'KRM');
  const fees = (await t.sql<any>("SELECT data FROM docs WHERE type='fee'")).map((r) => JSON.parse(r.data));
  const fee = feeFor(fees, o.prog, o.branch, o.pkg, today());
  const c = calcFee(fee, null, true);
  const s = { id: `LOF-26-000${n}`, first: 'List', last: `Kid${n}`, dob: '2014-02-02', branch: o.branch, fam: `FAM-26-0${n}`, parents: [{ name: 'List Parent', rel: 'Father', email: `list${n}@example.com`, mobile: '+971 50 111 3333' }], status: 'Active', comm: [] };
  const e = { id: `EN-26-0${n}`, stu: s.id, prog: o.prog, branch: o.branch, pkg: fee.pkg, date: today(), status: 'Active', cur: fee.cur, total: c.total, discInfo: null, term: 'PT1', opp: o.id };
  const changes = [
    { coll: 'students', id: s.id, op: 'upsert', doc: s }, { coll: 'enr', id: e.id, op: 'upsert', doc: e },
    { coll: 'ms', id: `MS-${n}`, op: 'upsert', doc: { id: `MS-${n}`, enr: e.id, stu: s.id, op: 'enrol' } },
    { coll: 'opps', id: o.id, op: 'upsert', doc: { ...o, stage: 'Enrolled', stu: s.id, decision: 'Accepted' }, base: o },
  ];
  const r = await t.call('POST', `/api/v1/opps/${o.id}/payment-link`, { token: await t.login(email), body: { changes, amount: c.total } });
  expect(r.status).toBe(201);
  return { link: r.body, opp: o };
}

describe('payment links list', () => {
  it('sends the live checkout through Gupshup to the parent saved in the opportunity form', async () => {
    const { link, opp } = await oppLink(USERS.priya, 804);
    const sandboxTemplateId = '1234567890';
    Object.assign(t.env, {
      GUPSHUP_PAYMENT_APP_NAME: 'fixture-payment-app', GUPSHUP_PAYMENT_SOURCE: '+919876543211',
      GUPSHUP_PAYMENT_TEMPLATE_ID: 'fixture-template-id', GUPSHUP_PAYMENT_API_KEY: 'fixture-payment-key',
      GUPSHUP_PAYMENT_TEMPLATES: '{"Payment link (Hindi)":"fixture-hindi-template-id"}',
      GUPSHUP_PAYMENT_SANDBOX_TEST_TEMPLATE_ID: sandboxTemplateId,
    });
    await t.setCfg((cfg) => { cfg.integ.wa.on = true; });
    await t.sql("UPDATE docs SET data=json_set(data,'$.wa',json('true')) WHERE type='lead' AND id=?", opp.lead);
    const { calls } = stubFetch([
      [/^https:\/\/api\.gupshup\.io\/wa\/api\/v1\/template\/msg$/, () => ({
        status: 202, json: { status: 'success', messageId: 'fixture-payment-id' },
      })],
    ]);
    const token = await t.login(USERS.priya);
    const path = `/api/v1/payments/links/${link.id}/whatsapp`;
    expect((await t.call('GET', path, { token })).body).toEqual({
      mobile: '+971501113333', templates: [
        { id: 'fixture-template-id', label: 'Payment link' },
        { id: 'fixture-hindi-template-id', label: 'Payment link (Hindi)' },
      ],
    });
    const send = (templateId?: string) => t.call('POST', path, { token, body: { mobile: '+971501113333', templateId } });
    expect((await send()).status).toBe(400);
    expect((await send('admissions-enquiry-id')).status).toBe(400);
    expect((await send(sandboxTemplateId)).status).toBe(400);
    expect(calls).toHaveLength(0);
    expect((await send('fixture-hindi-template-id')).body)
      .toEqual({ ok: true, messageId: 'fixture-payment-id' });
    expect(calls).toHaveLength(1);
    const params = new URLSearchParams(calls[0].body);
    expect(params.get('destination')).toBe('971501113333');
    expect(JSON.parse(params.get('template')!)).toEqual({ id: 'fixture-hindi-template-id', params: [link.url] });
    expect(calls[0].headers.apikey).toBe('fixture-payment-key');
  });

  it('shows the recipient, the sender and whether it was paid; counsellors see only their own links', async () => {
    const mine = await oppLink(USERS.priya, 801); // counsellor
    const send = await t.call('POST', `/api/v1/payments/links/${mine.link.id}/send`, { token: await t.login(USERS.priya), body: { channel: 'WhatsApp' } });
    expect(send.status).toBe(200);
    expect(await doc(t, 'comm', send.body.commId)).toMatchObject({
      ch: 'WhatsApp', text: expect.stringContaining(mine.link.url),
    });
    const theirs = (await t.call('POST', '/api/v1/payments/links', { token: await t.login(USERS.admin), body: { enrollmentId: 'EN-26-0002' } })).body;

    const p = await list(USERS.priya);
    expect(p.status).toBe(200);
    expect(p.body.own).toBe(true);
    expect(p.body.items.map((x: any) => x.id)).toEqual([mine.link.id]); // not the administrator's link
    const row = p.body.items[0];
    expect(row).toMatchObject({ kind: 'opp', status: 'created', createdBy: expect.any(String), sentVia: 'WhatsApp', sends: 1, opp: mine.opp.id });
    expect(row.parent).toBeTruthy();
    expect(row.sentTo).toBeTruthy();
    expect(row.url).toContain(`/webhooks/pay/l/${mine.link.id}`);

    const a = await list(USERS.admin);
    expect(a.body.own).toBe(false);
    expect(a.body.items.map((x: any) => x.id)).toEqual(expect.arrayContaining([mine.link.id, theirs.id]));
    expect(a.body.items.find((x: any) => x.id === theirs.id)).toMatchObject({ kind: 'collect', sentAt: null, enrollment: 'EN-26-0002' });

    // the parent pays: the list says so, with the receipt number
    await t.pay(mine.link.id);
    const after = (await list(USERS.priya)).body.items[0];
    expect(after.status).toBe('paid');
    expect(after.receipt).toMatch(/^RC-KRM-26-\d{4}$/);
    expect(after.studentId).toBe('LOF-26-000801');
  });

  it('keeps other branches out', async () => {
    await oppLink(USERS.hassan, 802); // Al Karama
    expect((await list(USERS.fatima)).body.items).toHaveLength(0); // Sports City counsellor
    expect((await list(USERS.khalid)).status).toBe(200); // Management can view payments
  });

  it('paginates past 500 links and searches and sorts across the whole history', async () => {
    await t.d1.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
      INSERT INTO payment_links (id, provider, enrollment_id, amount, currency, created_at, expires_at)
      SELECT printf('history-%03d', i), 'mock', 'EN-26-0002', i, 'INR', '2025-02-01T00:00:00.000Z',
        CASE WHEN i=1 THEN '2025-02-02T00:00:00.000Z' END FROM n`);
    const first = (await list(USERS.admin, '?limit=15')).body;
    expect(first).toMatchObject({ total: 501, limit: 15, offset: 0, totals: { links: 501, open: 500, unpaid: 1 } });
    expect(first.items).toHaveLength(15);
    expect(first.items[0].id).toBe('history-501');
    const last = (await list(USERS.admin, '?limit=15&offset=495')).body;
    expect(last.items.map((x: any) => x.id)).toEqual(['history-006', 'history-005', 'history-004', 'history-003', 'history-002', 'history-001']);
    const filtered = (await list(USERS.admin, '?q=HISTORY-001&status=unpaid')).body;
    expect(filtered).toMatchObject({ total: 1, totals: { links: 501 }, items: [{ id: 'history-001', status: 'expired' }] });
    expect((await list(USERS.admin, '?q=history-001&status=open')).body).toMatchObject({ total: 0, items: [] });
    const sorted = (await list(USERS.admin, '?limit=1&sort=amount&direction=asc')).body;
    expect(sorted).toMatchObject({ total: 501, items: [{ id: 'history-001' }] });
    expect((await list(USERS.priya, '?limit=15')).body).toMatchObject({ total: 0, totals: { links: 0 } });
  });

  it('keeps and searches earlier recipients after the parent changes contact or the link is resent', async () => {
    const { link, opp } = await oppLink(USERS.hassan, 803);
    const send = async (email: string, channel: string) => t.call('POST', `/api/v1/payments/links/${link.id}/send`, {
      token: await t.login(email), body: { channel },
    });
    const earlierPhone = '+971 55 123 7788';
    const laterEmail = 'later-parent@example.com';
    await t.sql("UPDATE docs SET data=json_set(data,'$.phone',?,'$.parent','Earlier parent') WHERE type='lead' AND id=?", earlierPhone, opp.lead);
    expect((await send(USERS.priya, 'WhatsApp')).status).toBe(200);
    await t.sql("UPDATE docs SET data=json_set(data,'$.phone','+971 55 123 8899','$.email',?,'$.parent','Later parent') WHERE type='lead' AND id=?", laterEmail, opp.lead);
    expect((await send(USERS.hassan, 'Email')).status).toBe(200);

    const earlier = await list(USERS.priya, '?q=' + encodeURIComponent(earlierPhone));
    expect(earlier.body).toMatchObject({ own: true, total: 1, items: [{ id: link.id, sends: 2, sendHistory: [
      { to: laterEmail, recipient: 'Later parent', via: 'Email', by: 'Hassan Ali', at: expect.any(String), status: expect.any(String) },
      { to: earlierPhone, recipient: 'Earlier parent', via: 'WhatsApp', by: 'Priya Nair', at: expect.any(String), status: expect.any(String) },
    ] }] });
    expect((await list(USERS.fatima, '?q=' + encodeURIComponent(earlierPhone))).body).toMatchObject({ total: 0, items: [] });
  });

  it('records reminder links as sent by the payment reminder', async () => {
    const { reminderLink } = await import('../../src/domain/workflows');
    const { Repo } = await import('../../src/lib/db');
    const l = await reminderLink(t.env, new Repo(t.env.DB, 'Email automation'), 'EN-26-0002', 50);
    const row = (await list(USERS.admin)).body.items.find((x: any) => x.id === l.id);
    expect(row).toMatchObject({ kind: 'reminder', sentBy: 'Payment reminder', sentVia: 'Email', expiresAt: null });
  });
});
