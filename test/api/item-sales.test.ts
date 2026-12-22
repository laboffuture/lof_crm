// Item Sell: Reception sells items from branch stock with a GST invoice; Management looks on; stock can never go below
// zero, a repeated click never sells twice, and invoice numbers run without gaps.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';
import { financialYear, inWords, saleTotals } from '../../src/domain/item-sales';
import { saleBillingDoc } from '../../src/domain/item-docs';
import { invoicePdf, receiptPdf } from '../../src/domain/billing-docs';
import { PDFDocument } from 'pdf-lib';

let t: TestCtx;
const call = async (email: string, method: string, path: string, body?: any) =>
  t.call(method, '/api/v1/sell' + path, { token: await t.login(email), body });
const KIT = {
  name: 'Robotics Kit',
  sku: 'kit-rob-01',
  cat: 'DIY kits',
  hsn: '9503',
  price: 1850,
  reorder: 5,
  cgstPct: 9,
  sgstPct: 9,
};
const addItem = async (over: any = {}, open: any = { BLR: 10 }) => {
  const r = await call(USERS.admin, 'POST', '/items', { ...KIT, ...over, open });
  expect(r.status, r.text).toBe(201);
  return r.body.item;
};
let n = 0;
const sale = (lines: any[], total: number, over: any = {}) => ({
  key: `checkout-key-${String(++n).padStart(6, '0')}`,
  branch: 'BLR',
  lines,
  total,
  customer: { name: 'Meghna Bhat' },
  method: 'Cash',
  ...over,
});
const stock = async (item: string, branch = 'BLR') =>
  (await t.sql<any>('SELECT qty FROM item_stock WHERE item_id=? AND branch=?', item, branch))[0]?.qty ?? 0;

beforeEach(async () => {
  t = await setup();
  await t.sql("UPDATE docs SET data=json_set(data,'$.gstin','29ABCDE1234F1Z5') WHERE type='branch' AND id='BLR'");
  await t.sql("UPDATE docs SET branch='BLR', data=json_set(data,'$.branch','BLR') WHERE type='staff' AND id='S10'"); // Layla, Reception
});

describe('item sales', () => {
  it('sells from stock: GST invoice, next number, stock taken, audited', async () => {
    const i = await addItem();
    expect(i).toMatchObject({ id: 'IT-001', sku: 'KIT-ROB-01' });
    const r = await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 2 }], 4366));
    expect(r.status, r.text).toBe(201);
    const s = r.body.sale;
    expect(s).toMatchObject({
      taxable: 3700,
      cgst: 333,
      sgst: 333,
      total: 4366,
      status: 'Paid',
      byName: 'Layla Haddad',
    });
    expect(s.no).toBe(`BLR/${financialYear(new Date().toISOString())}/0001`);
    expect(s.no.length).toBeLessThanOrEqual(16);
    expect(s.seller).toMatchObject({ gstin: '29ABCDE1234F1Z5', state: 'Karnataka', sc: '29' });
    expect(s.words).toBe('INR Four Thousand Three Hundred Sixty Six Only');
    expect(await stock(i.id)).toBe(8);
    expect(await t.sql("SELECT id FROM docs WHERE type='audit' AND ref1=?", s.no)).toHaveLength(1);
    const pdf = await call(USERS.layla, 'GET', `/sales/${s.id}/invoice.pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.text.startsWith('%PDF')).toBe(true);
  });

  it('never sells the same unit twice, and leaves no gap in the numbers when a sale fails', async () => {
    const i = await addItem({}, { BLR: 3 });
    const rs = await Promise.all(
      [1, 2, 3, 4, 5].map(() => call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([201, 201, 201, 409, 409]);
    expect(rs.find((r) => r.status === 409)!.body.error).toMatch(/only 0 in stock/);
    expect(await stock(i.id)).toBe(0);
    const nos = rs
      .filter((r) => r.status === 201)
      .map((r) => r.body.sale.no.slice(-4))
      .sort();
    expect(nos).toEqual(['0001', '0002', '0003']);
  });

  it('takes nothing when one line of the cart is short', async () => {
    const a = await addItem();
    const b = await addItem({ sku: 'B-1', name: 'Goggles', price: 100 }, { BLR: 1 });
    const r = await call(
      USERS.layla,
      'POST',
      '/sales',
      sale(
        [
          { id: a.id, qty: 1 },
          { id: b.id, qty: 2 },
        ],
        2419,
      ),
    );
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/Goggles: only 1 in stock/);
    expect([await stock(a.id), await stock(b.id)]).toEqual([10, 1]);
  });

  it('a repeated click gives the same invoice', async () => {
    const i = await addItem();
    const s = sale([{ id: i.id, qty: 1 }], 2183);
    const [a, b] = await Promise.all([call(USERS.layla, 'POST', '/sales', s), call(USERS.layla, 'POST', '/sales', s)]);
    const c = await call(USERS.layla, 'POST', '/sales', s);
    expect(new Set([a, b, c].map((r) => r.body.sale.no)).size).toBe(1);
    expect(await stock(i.id)).toBe(9);
  });

  it('uses its own prices and stops when the screen showed another total', async () => {
    const i = await addItem();
    const r = await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1, rate: 1 }], 1.18));
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/price changed.*2,183\.00/);
    expect(await stock(i.id)).toBe(10);
  });

  it('checks the customer, the payment and the cart', async () => {
    const i = await addItem();
    const bad = async (over: any) =>
      (await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183, over))).body.error;
    expect(await bad({ customer: { name: ' ' } })).toMatch(/customer name/);
    expect(await bad({ customer: { name: 'A', phone: 'abc' } })).toMatch(/valid phone/);
    expect(await bad({ customer: { name: 'A', student: 'LOF-26-000001' } })).toMatch(/student of this branch/);
    expect(await bad({ method: 'UPI' })).toMatch(/reference is required for UPI/);
    expect(await bad({ method: 'Shells' })).toMatch(/payment method/);
    expect(await bad({ lines: [{ id: i.id, qty: 1.5 }] })).toMatch(/whole numbers/);
    expect(await bad({ lines: [{ id: i.id, qty: -1 }] })).toMatch(/whole numbers/);
    expect(await bad({ lines: [] })).toMatch(/at least one item/);
    expect(await bad({ branch: 'HYD' })).toMatch(/outside your branch access/);
    expect(await bad({ branch: 'KRM' })).toMatch(/cannot be sold at this branch/);
    expect(await stock(i.id)).toBe(10);
  });

  it('does not issue a tax invoice without a GSTIN', async () => {
    const i = await addItem();
    await t.sql("UPDATE docs SET data=json_set(data,'$.gstin','') WHERE type='branch' AND id='BLR'");
    expect((await call(USERS.layla, 'GET', '')).body.branches[0].problem).toMatch(/no GSTIN/);
    expect((await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).body.error).toMatch(
      /no GSTIN/,
    );
  });

  it('keeps issued invoices as they were and stops selling inactive items', async () => {
    const i = await addItem();
    const s = (await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).body.sale;
    expect(
      (await call(USERS.admin, 'PUT', '/items/' + i.id, { ...KIT, name: 'New name', price: 99, active: false })).status,
    ).toBe(200);
    expect((await doc(t, 'sale', s.id)).lines[0]).toMatchObject({ name: 'Robotics Kit', rate: 1850 });
    expect((await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 116.82))).body.error).toMatch(
      /no longer for sale/,
    );
  });
});

describe('GST per item', () => {
  it('charges each item its own CGST and SGST, and issues the fee-style invoice and receipt', async () => {
    const a = await addItem();
    const b = await addItem({ sku: 'TEE-1', name: 'LOF T-shirt', cat: 'Apparel', hsn: '6109', price: 200, cgstPct: 2.5, sgstPct: 2.5 });
    expect(b).toMatchObject({ cgstPct: 2.5, sgstPct: 2.5 });
    // 1 kit: 1850 + 166.50 + 166.50; 2 shirts: 400 + 10 + 10
    const r = await call(USERS.layla, 'POST', '/sales', sale([{ id: a.id, qty: 1 }, { id: b.id, qty: 2 }], 2603));
    expect(r.status, r.text).toBe(201);
    const s = r.body.sale;
    expect(s).toMatchObject({ taxable: 2250, cgst: 176.5, sgst: 176.5, total: 2603, gstPct: null });
    expect(s.lines.map((l: any) => [l.cgstPct, l.sgstPct, l.cgst])).toEqual([
      [9, 9, 166.5],
      [2.5, 2.5, 10],
    ]);
    const docs = await call(USERS.layla, 'GET', `/sales/${s.id}/docs`);
    expect(docs.status).toBe(200);
    expect(docs.body.invoice).toContain('Tax Invoice');
    expect(docs.body.invoice).toContain('GST summary');
    expect(docs.body.invoice).toContain('9% + 9%');
    expect(docs.body.invoice).toContain('2.5% + 2.5%');
    expect(docs.body.invoice).toContain(s.no);
    expect(docs.body.receipt).toContain('Payment history');
    expect(docs.body.receipt).toContain('RC-' + s.no.replace(/\//g, '-'));
    for (const f of ['invoice.pdf', 'receipt.pdf']) {
      const pdf = await call(USERS.layla, 'GET', `/sales/${s.id}/${f}`);
      expect(pdf.status, f).toBe(200);
      expect(pdf.text.startsWith('%PDF')).toBe(true);
    }
    const page = await call(USERS.layla, 'GET', `/sales/${s.id}/receipt`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Receipt');
  });

  it('one rate on the whole invoice keeps it in the GST summary headings; a long cart goes on to a second page', async () => {
    const items = [];
    for (let k = 0; k < 14; k++) items.push(await addItem({ sku: 'P-' + k, name: 'Pencil ' + k, price: 10, cgstPct: 6, sgstPct: 6 }));
    const r = await call(USERS.layla, 'POST', '/sales', sale(items.map((i) => ({ id: i.id, qty: 1 })), 156.8));
    expect(r.status, r.text).toBe(201);
    expect(r.body.sale.gstPct).toBe(12);
    const docs = (await call(USERS.layla, 'GET', `/sales/${r.body.sale.id}/docs`)).body;
    expect(docs.invoice).toContain('CGST @ 6%');
    expect(docs.invoice).toContain('SGST @ 6%');
    expect((await call(USERS.layla, 'GET', `/sales/${r.body.sale.id}/invoice.pdf`)).status).toBe(200);
    const pages = async (bytes: Uint8Array) => (await PDFDocument.load(bytes)).getPageCount();
    const d = saleBillingDoc(r.body.sale);
    expect(await pages(await invoicePdf(d))).toBeGreaterThan(1);
    expect(await pages(await receiptPdf(d))).toBeGreaterThan(1);
  });

  it('only the System Administrator sets the GST; an item without it cannot be sold', async () => {
    const miss = await call(USERS.admin, 'POST', '/items', { ...KIT, sku: 'NO-TAX', cgstPct: '', open: {} });
    expect(miss.status).toBe(422);
    expect(miss.body.details.field).toBe('cgstPct');
    expect((await call(USERS.admin, 'POST', '/items', { ...KIT, sku: 'BIG', sgstPct: 60, open: {} })).body.details.field).toBe('sgstPct');
    // Reception allowed to manage the inventory still cannot set or change the tax
    await t.sql("UPDATE settings SET data=json_set(data,'$.inventory.Reception','VCE') WHERE key='perms'");
    const add = await call(USERS.layla, 'POST', '/items', { ...KIT, sku: 'BAG-1', cgstPct: 1, sgstPct: 1, open: { BLR: 5 } });
    expect(add.status, add.text).toBe(201);
    expect(add.body.item).toMatchObject({ cgstPct: null, sgstPct: null });
    const sold = await call(USERS.layla, 'POST', '/sales', sale([{ id: add.body.item.id, qty: 1 }], 1850));
    expect(sold.status).toBe(409);
    expect(sold.body.error).toMatch(/no GST rate yet/);
    await call(USERS.layla, 'PUT', '/items/' + add.body.item.id, { ...KIT, sku: 'BAG-1', cgstPct: 1, sgstPct: 1 });
    expect(await doc(t, 'item', add.body.item.id)).toMatchObject({ cgstPct: null, sgstPct: null });
    const set = await call(USERS.admin, 'PUT', '/items/' + add.body.item.id, { ...KIT, sku: 'BAG-1', cgstPct: 6, sgstPct: 6 });
    expect(set.status, set.text).toBe(200);
    const k = await call(USERS.layla, 'PUT', '/items/' + add.body.item.id, { ...KIT, sku: 'BAG-1', price: 1900, cgstPct: 0, sgstPct: 0 });
    expect(k.body.item).toMatchObject({ price: 1900, cgstPct: 6, sgstPct: 6 });
    expect((await call(USERS.layla, 'POST', '/sales', sale([{ id: add.body.item.id, qty: 1 }], 2128))).status).toBe(201);
    expect((await call(USERS.layla, 'GET', '')).body.taxRole).toBe('System Administrator');
  });

  it('an item saved before rates were set per item keeps CGST 9% + SGST 9%', async () => {
    const i = await addItem();
    await t.sql("UPDATE docs SET data=json_remove(data,'$.cgstPct','$.sgstPct') WHERE type='item' AND id=?", i.id);
    expect((await call(USERS.layla, 'GET', '')).body.items[0]).toMatchObject({ cgstPct: 9, sgstPct: 9 });
    const r = await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183));
    expect(r.status, r.text).toBe(201);
    expect(r.body.sale).toMatchObject({ cgst: 166.5, sgst: 166.5, gstPct: 18 });
  });

  it('shows an invoice issued before rates were set per item at its own rate', async () => {
    const i = await addItem();
    const s = (await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).body.sale;
    await t.sql("UPDATE docs SET data=json_remove(data,'$.lines[0].cgstPct','$.lines[0].sgstPct') WHERE type='sale' AND id=?", s.id);
    const docs = (await call(USERS.layla, 'GET', `/sales/${s.id}/docs`)).body;
    expect(docs.invoice).toContain('CGST @ 9%');
    expect((await call(USERS.layla, 'GET', `/sales/${s.id}/receipt.pdf`)).status).toBe(200);
  });
});

describe('inventory', () => {
  it('validates items and keeps SKUs unique', async () => {
    const i = await addItem();
    const bad = async (over: any) => (await call(USERS.admin, 'POST', '/items', { ...KIT, sku: 'X-1', ...over })).body;
    expect(await bad({ sku: 'KIT-ROB-01' })).toMatchObject({
      error: 'This SKU already exists',
      details: { field: 'sku' },
    });
    expect((await bad({ hsn: '95' })).details.field).toBe('hsn');
    expect((await bad({ price: 0 })).details.field).toBe('price');
    expect((await bad({ open: { BLR: -2 } })).details.field).toBe('open_BLR');
    const j = await addItem({ sku: 'X-2' });
    expect((await call(USERS.admin, 'PUT', '/items/' + j.id, { ...KIT })).body.error).toMatch(/already exists/);
    expect((await doc(t, 'item', i.id)).sku).toBe('KIT-ROB-01');
  });

  it('adds and reduces stock, never below zero', async () => {
    const i = await addItem();
    const adj = (b: any) => call(USERS.admin, 'POST', `/items/${i.id}/stock`, { branch: 'BLR', ...b });
    expect((await adj({ kind: 'add', qty: '5', note: 'Delivery' })).body.qty).toBe(15);
    expect((await adj({ kind: 'sub', qty: 16 })).body.error).toMatch(/current stock \(15\)/);
    expect((await adj({ kind: 'sub', qty: 15 })).body.qty).toBe(0);
    expect((await adj({ kind: 'add', qty: 1, branch: 'KRM' })).status).toBe(403);
  });
});

describe('who can use it', () => {
  it('Reception and System Administrator sell, Management only views, the others have no access', async () => {
    const i = await addItem();
    expect((await call(USERS.admin, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).status).toBe(201);
    expect((await call(USERS.khalid, 'GET', '')).body.items).toHaveLength(1);
    expect((await call(USERS.khalid, 'GET', '/sales')).body).toMatchObject({ count: 1, total: 2183, gst: 333 });
    expect((await call(USERS.khalid, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).status).toBe(403);
    expect((await call(USERS.khalid, 'POST', '/items', KIT)).status).toBe(403);
    expect(
      (await call(USERS.khalid, 'POST', `/items/${i.id}/stock`, { branch: 'BLR', kind: 'add', qty: 1 })).status,
    ).toBe(403);
    for (const who of [USERS.priya, USERS.hassan, USERS.deepa]) {
      expect((await call(who, 'GET', '')).status).toBe(403);
      expect((await call(who, 'GET', '/sales')).status).toBe(403);
    }
  });

  it('Reception sees stock and price but cannot add, change or delete items, prices or stock', async () => {
    const i = await addItem();
    expect((await call(USERS.layla, 'GET', '')).body.items[0]).toMatchObject({ price: 1850, stock: { BLR: 10 } });
    expect((await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).status).toBe(201);
    for (const who of [USERS.layla, USERS.khalid]) {
      expect((await call(who, 'POST', '/items', { ...KIT, sku: 'X-9' })).status).toBe(403);
      expect((await call(who, 'PUT', `/items/${i.id}`, { ...KIT, price: 1 })).status).toBe(403);
      expect((await call(who, 'DELETE', `/items/${i.id}`)).status).toBe(403);
      expect((await call(who, 'POST', `/items/${i.id}/stock`, { branch: 'BLR', kind: 'add', qty: 1 })).status).toBe(403);
    }
    expect((await doc(t, 'item', i.id)).price).toBe(1850);
    expect(await stock(i.id)).toBe(9);
  });

  it('the System Administrator deletes an item; its invoices stay', async () => {
    const i = await addItem();
    const s = (await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).body.sale;
    expect((await call(USERS.admin, 'DELETE', `/items/${i.id}`)).status).toBe(200);
    expect((await call(USERS.layla, 'GET', '')).body.items).toEqual([]);
    expect(await t.sql('SELECT * FROM item_stock WHERE item_id=?', i.id)).toEqual([]);
    expect((await call(USERS.layla, 'GET', '/sales')).body.sales[0].lines[0].name).toBe('Robotics Kit');
    expect((await call(USERS.layla, 'GET', `/sales/${s.id}/invoice.pdf`)).status).toBe(200);
    expect((await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).status).toBe(409);
    expect((await call(USERS.admin, 'DELETE', `/items/${i.id}`)).status).toBe(404);
  });

  it('shows Reception only the invoices of her branch, and searches them', async () => {
    const i = await addItem();
    const a = (await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).body.sale;
    await call(
      USERS.layla,
      'POST',
      '/sales',
      sale([{ id: i.id, qty: 1 }], 2183, { customer: { name: 'Suresh 100%' }, method: 'UPI', ref: 'UPI-77' }),
    );
    const find = async (q: string) => (await call(USERS.layla, 'GET', '/sales?q=' + encodeURIComponent(q))).body;
    expect((await find('')).count).toBe(2);
    expect((await find('meghna')).sales.map((s: any) => s.no)).toEqual([a.no]);
    expect((await find('upi-77')).count).toBe(1);
    expect((await find('%')).count).toBe(1);
    await t.sql("UPDATE docs SET branch='HYD', data=json_set(data,'$.branch','HYD') WHERE type='staff' AND id='S10'");
    expect((await find('')).count).toBe(0);
    expect((await call(USERS.layla, 'GET', '/sales?branch=BLR')).status).toBe(403);
    expect((await call(USERS.layla, 'GET', `/sales/${a.id}/invoice.pdf`)).status).toBe(403);
  });
});

describe('records', () => {
  it('follows a branch Short ID change and is part of the backup', async () => {
    const i = await addItem();
    await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183));
    const { renameBranch } = await import('../../src/domain/branch-rename');
    const { Repo } = await import('../../src/lib/db');
    await renameBranch(new Repo(t.env.DB, 'test'), 'BLR', 'BNG');
    expect(await stock(i.id, 'BNG')).toBe(9);
    const r = await call(USERS.admin, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183, { branch: 'BNG' }));
    expect(r.body.sale.no).toMatch(/^BNG\/.*\/0002$/);
    const b = await t.call('GET', '/api/v1/admin/db/backup', { token: await t.login(USERS.admin) });
    const data = JSON.parse(b.text);
    expect(data.itemStock).toEqual([{ item_id: i.id, branch: 'BNG', qty: 8 }]);
    expect(data.docs.filter((d: any) => d.type === 'sale')).toHaveLength(2);
  });

  it('works out tax per line, the financial year and the amount in words', () => {
    const x = saleTotals([
      { qty: 3, rate: 33.33, cgstPct: 9, sgstPct: 9 },
      { qty: 1, rate: 0.05, cgstPct: 9, sgstPct: 9 },
    ]);
    expect(x).toMatchObject({ taxable: 100.04, cgst: 9, sgst: 9, total: 118.04 });
    expect(x.total).toBeCloseTo(
      x.lines.reduce((a, l) => a + l.amt, 0),
      2,
    );
    expect(financialYear('2026-03-31T18:00:00Z')).toBe('25-26'); // 23:30 in India
    expect(financialYear('2026-03-31T18:31:00Z')).toBe('26-27'); // 1 April in India
    expect(inWords(12345678.9)).toBe(
      'INR One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight and Ninety Paise Only',
    );
    expect(inWords(100)).toBe('INR One Hundred Only');
  });
});

describe('date filters', () => {
  it('invoices: whole days in India time, list and totals alike', async () => {
    const i = await addItem();
    const a = (await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).body.sale;
    const b = (await call(USERS.layla, 'POST', '/sales', sale([{ id: i.id, qty: 1 }], 2183))).body.sale;
    const at = (id: string, iso: string) =>
      t.sql("UPDATE docs SET at=?, data=json_set(data,'$.at',?) WHERE type='sale' AND id=?", iso, iso, id);
    await at(a.id, '2026-12-01T18:29:00.000Z'); // 23:59 on 1 December in India
    await at(b.id, '2026-12-01T18:31:00.000Z'); // 00:01 on 2 December
    const find = async (q: string) => (await call(USERS.layla, 'GET', '/sales?' + q)).body;
    const one = await find('from=2026-12-01&to=2026-12-01');
    expect(one.sales.map((s: any) => s.id)).toEqual([a.id]);
    expect(one).toMatchObject({ count: 1, total: 2183 });
    expect((await find('from=2026-12-02')).sales.map((s: any) => s.id)).toEqual([b.id]);
    expect((await find('to=2026-11-30')).count).toBe(0);
    expect((await find("from=x' OR 1=1")).count).toBe(2); // not a date: ignored
  });

  it('database viewer: by the date column of the table, also in the export', async () => {
    const token = await t.login(USERS.admin);
    const get = (path: string) => t.call('GET', '/api/v1/admin/db/' + path, { token });
    const tables = (await get('tables')).body.datasets;
    const col = (name: string) => tables.find((x: any) => x.name === name).date;
    expect([col('leads'), col('students'), col('tasks'), col('targets'), col('sequences')]).toEqual([
      'enquiry_at',
      'registered_on',
      'due',
      '',
      '',
    ]);
    for (const d of tables) expect((await get(`rows?name=${d.name}&from=2026-01-01&to=2027-12-31`)).status, d.name).toBe(200);
    const all = (await get('rows?name=leads&limit=500')).body;
    const n = all.columns.indexOf('enquiry_at');
    const day = (v: string) => new Date(Date.parse(v) + 4 * 36e5).toISOString().slice(0, 10);
    const pick = day(all.rows[0][n]);
    const some = (await get(`rows?name=leads&limit=500&from=${pick}&to=${pick}`)).body;
    expect(some.total).toBe(all.rows.filter((r: any) => day(r[n]) === pick).length);
    expect(some.total).toBeLessThan(all.total);
    expect((await get(`rows.csv?name=leads&from=${pick}&to=${pick}`)).text.trim().split('\r\n').length).toBe(some.total + 1);
  });

  it('payment links: created between two days', async () => {
    const token = await t.login(USERS.khalid);
    const r = await t.call('GET', '/api/v1/payments/link-list?from=2026-01-01&to=2026-01-02&q=a', { token });
    expect(r.status, r.text).toBe(200);
    expect(r.body.total).toBe(0);
  });
});
