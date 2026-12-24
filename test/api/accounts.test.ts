// Accounts view: the accounts team sees course payments with their tax, cancelled transactions, refunds and
// Item Sell invoices of every branch, and downloads their invoices and receipts – and nothing else in the CRM.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, type TestCtx } from '../helpers/app';

let t: TestCtx;
const ACCOUNTS = USERS.khalid; // made an Accounts user in each test
beforeEach(async () => {
  t = await setup();
  await t.sql("UPDATE docs SET data=json_set(data,'$.role','Accounts'), owner='Accounts' WHERE type='staff' AND id='S11'");
});
const get = async (path: string, email = ACCOUNTS) => t.call('GET', path, { token: await t.login(email) });

describe('Accounts view', () => {
  it('shows every course payment of every branch with the tax inside it', async () => {
    const r = await get('/api/v1/accounts');
    expect(r.status, r.text).toBe(200);
    const all = await t.sql<any>("SELECT id FROM docs WHERE type='payment' AND is_test=0");
    expect(r.body.payments.length).toBe(all.length);
    expect(new Set(r.body.branches.map((b: any) => b.id)).size).toBeGreaterThan(1);
    for (const p of r.body.payments) {
      // amount = taxable value + CGST + SGST + VAT, to the paisa / fils
      expect(Math.abs(p.taxable + p.cgst + p.sgst + p.vat - p.amount)).toBeLessThan(0.011);
      expect(p.receiptNo).toBeTruthy();
      expect(p.invoiceNo).toMatch(/^INV-/);
      expect(p.when).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
      if (p.cur === 'INR' && p.tax > 0) expect(p.cgst + p.sgst).toBeGreaterThan(0);
      if (p.cur === 'AED') expect(p.cgst + p.sgst).toBe(0);
    }
  });

  it('lists cancelled transactions with who cancelled them and why', async () => {
    const p = (await t.sql<any>("SELECT id FROM docs WHERE type='payment' AND is_test=0 LIMIT 1"))[0];
    await t.sql(
      "UPDATE docs SET status='Cancelled', data=json_set(data,'$.status','Cancelled','$.cancel',json(?)) WHERE type='payment' AND id=?",
      JSON.stringify({ at: '2026-12-20T08:00:00.000Z', by: 'Hassan Ali', parentAware: 'Yes', reason: 'Wrong course chosen' }),
      p.id,
    );
    const r = await get('/api/v1/accounts');
    const c = r.body.cancelled.find((x: any) => x.id === p.id);
    expect(c.cancel).toMatchObject({ by: 'Hassan Ali', parentAware: 'Yes', reason: 'Wrong course chosen' });
    expect(r.body.payments.find((x: any) => x.id === p.id).status).toBe('Cancelled');
  });

  it('includes Item Sell invoices with CGST and SGST, and filters by branch and day', async () => {
    const sale = {
      id: 'SL-BLR-26-27-0001', no: 'BLR/26-27/0001', branch: 'BLR', at: '2026-12-10T06:00:00.000Z', status: 'Paid',
      method: 'Cash', ref: '', by: 'S10', byName: 'Layla Haddad', cust: { type: 'walkin', name: 'Walk-in Parent', phone: '' },
      lines: [
        { name: 'Robot kit', qty: 1, rate: 1000, cgstPct: 9, sgstPct: 9, taxable: 1000, cgst: 90, sgst: 90, amt: 1180 },
        { name: 'T-shirt', qty: 2, rate: 250, cgstPct: 2.5, sgstPct: 2.5, taxable: 500, cgst: 12.5, sgst: 12.5, amt: 525 },
      ],
      taxable: 1500, cgst: 102.5, sgst: 102.5, total: 1705, gstPct: null, seller: { name: 'Bengaluru', gstin: '29ABCDE1234F1Z5' },
    };
    await t.sql(
      "INSERT INTO docs (type,id,branch,status,owner,ref1,ref2,at,data,updated_by) VALUES ('sale',?,?,?,?,NULL,?,?,?,'test')",
      sale.id, 'BLR', 'Paid', 'S10', 'k1', sale.at, JSON.stringify(sale),
    );
    const r = await get('/api/v1/accounts?branch=BLR&from=2026-12-10&to=2026-12-10');
    expect(r.status, r.text).toBe(200);
    expect(r.body.sales).toHaveLength(1);
    expect(r.body.sales[0]).toMatchObject({ invoiceNo: 'BLR/26-27/0001', taxable: 1500, cgst: 102.5, sgst: 102.5, total: 1705 });
    expect(r.body.sales[0].rates).toHaveLength(2);
    expect(r.body.payments.every((p: any) => p.branch === 'BLR' && p.day === '2026-12-10')).toBe(true);
    expect((await get('/api/v1/accounts?from=2026-12-11&to=2026-12-31')).body.sales).toHaveLength(0);
    // and its invoice PDF
    const pdf = await get(`/api/v1/sell/sales/${sale.id}/invoice.pdf`);
    expect(pdf.status, pdf.text.slice(0, 200)).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
  });

  it('downloads course invoices and receipts', async () => {
    const p = (await get('/api/v1/accounts')).body.payments[0];
    for (const f of ['invoice', 'receipt']) {
      const r = await get(`/api/v1/payments/${p.id}/${f}.pdf`);
      expect(r.status, r.text.slice(0, 200)).toBe(200);
      expect(r.headers.get('content-type')).toBe('application/pdf');
    }
  });

  it('the accounts team gets no leads, students or enrolments, and cannot open them', async () => {
    const b = await get('/api/v1/bootstrap');
    expect(b.status, b.text.slice(0, 200)).toBe(200);
    for (const k of ['leads', 'opps', 'students', 'enr', 'pay', 'calls', 'comms', 'tasks', 'approvals'])
      expect(b.body.data[k], k).toEqual([]);
    expect((await get('/api/v1/leads/LD-26-1001')).status).toBe(403);
    expect(b.body.data.perms.accounts.Accounts).toBe('V');
    expect(b.body.data.perms.leads.Accounts).toBe('');
  });

  it('is not for counsellors or reception', async () => {
    expect((await get('/api/v1/accounts', USERS.priya)).status).toBe(403);
    expect((await get('/api/v1/accounts', USERS.layla)).status).toBe(403);
    expect((await get('/api/v1/accounts', USERS.admin)).status).toBe(200);
  });
});
