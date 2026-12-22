// Item Sell: items, stock per branch, and counter sales with a GST invoice (INR branches).
// The server sets every price, tax amount, invoice number and stock change; the browser only says what is in the cart.
import type { Repo } from '../lib/db';
import { nowIso } from '../lib/db';
import { HttpError, type User } from '../types';
import { auditStmt, gstProblem, money, r2 } from './core';
import { inList } from '../lib/auth';
import { dateRange } from '../lib/date-range';

/** GST on items before rates were set per item: 18% (CGST 9% + SGST 9%). Items saved before then keep it. */
export const ITEM_GST_PCT = 18;
export const ITEM_CATS = ['DIY kits', 'Electronics', 'Apparel', 'Stationery', 'Accessories'];
const MAX_RATE = 50;
export const TAX_ROLE = 'System Administrator';

/** The CGST and SGST rates of an item (percent); null while a System Administrator has not set them yet. */
export function itemTax(i: any): { cgstPct: number; sgstPct: number } | null {
  if (!i || !('cgstPct' in i)) return { cgstPct: ITEM_GST_PCT / 2, sgstPct: ITEM_GST_PCT / 2 }; // an older item
  if (i.cgstPct == null || i.sgstPct == null) return null;
  return { cgstPct: +i.cgstPct, sgstPct: +i.sgstPct };
}
const rate = (v: unknown, field: string, label: string) => {
  const t = String(v ?? '').trim(),
    n = Number(t);
  if (t === '' || !Number.isFinite(n) || n < 0 || n > MAX_RATE || Math.round(n * 1000) / 1000 !== n)
    throw new HttpError(422, `Enter the ${label} rate in percent, 0 to ${MAX_RATE} (e.g. 9 or 2.5)`, { field });
  return n;
};
const MAX_LINES = 50;
const MAX_QTY = 100_000;
const MAX_PRICE = 1_000_000;
const MAX_TOTAL = 999_999_999;
const TZ_INDIA = 'Asia/Kolkata';

const txt = (v: unknown, n: number) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);
const whole = (v: unknown) => {
  const n = typeof v === 'number' ? v : /^\d+$/.test(String(v ?? '').trim()) ? Number(v) : NaN;
  return Number.isSafeInteger(n) ? n : NaN;
};
const failed = (e: unknown, kind: 'CHECK' | 'UNIQUE') =>
  String((e as Error)?.message).includes(`${kind} constraint failed`);

/** Tax is worked out per line and added up, so the invoice columns always add up to its totals. */
export function saleTotals<T extends { qty: number; rate: number; cgstPct: number; sgstPct: number }>(rows: T[]) {
  const lines = rows.map((r) => {
    const taxable = r2(r.qty * r.rate),
      cgst = r2((taxable * r.cgstPct) / 100),
      sgst = r2((taxable * r.sgstPct) / 100);
    return { ...r, taxable, cgst, sgst, amt: r2(taxable + cgst + sgst) };
  });
  const sum = (k: 'taxable' | 'cgst' | 'sgst' | 'amt') => r2(lines.reduce((a, l) => a + l[k], 0));
  return { lines, taxable: sum('taxable'), cgst: sum('cgst'), sgst: sum('sgst'), total: sum('amt') };
}

/** Indian financial year of a moment, e.g. 26-27 (April to March). */
export function financialYear(iso: string) {
  const [y, m] = new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ_INDIA }).split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${String(start).slice(2)}-${String(start + 1).slice(2)}`;
}

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const two = (n: number) => (n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : ''));
const three = (n: number) =>
  [n >= 100 ? ONES[Math.floor(n / 100)] + ' Hundred' : '', n % 100 ? two(n % 100) : ''].filter(Boolean).join(' ');
export function inWords(v: number) {
  const all = Math.round(v * 100),
    rupees = Math.floor(all / 100),
    paise = all % 100;
  const parts: [number, string][] = [
    [Math.floor(rupees / 1e7), 'Crore'],
    [Math.floor((rupees % 1e7) / 1e5), 'Lakh'],
    [Math.floor((rupees % 1e5) / 1e3), 'Thousand'],
    [rupees % 1e3, ''],
  ];
  const s =
    parts
      .filter((x) => x[0] > 0)
      .map(([n, u]) => three(n) + (u ? ' ' + u : ''))
      .join(' ') || 'Zero';
  return `INR ${s}${paise ? ` and ${two(paise)} Paise` : ''} Only`;
}

/** GST state codes (the first two digits of a GSTIN) – the place of supply on the invoice. */
const STATES: Record<string, string> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
};

const sells = (b: any) => b.cur === 'INR' && !b.archived && b.status !== 'Closed';
/** Why a branch cannot issue GST invoices yet ('' when it can). */
export const invoiceProblem = (b: any) => {
  if (!txt(b.gstin, 20)) return `${b.name} has no GSTIN. A System Administrator adds it under Settings → Branches.`;
  return gstProblem(b) ? `${b.name}: ${gstProblem(b)}` : '';
};

/** Branches this user can sell at: their own INR branches that are not closed. */
export async function sellBranches(repo: Repo, user: User) {
  return (await repo.many<any>('branch')).filter((b) => sells(b) && user.scope.includes(b.id));
}
async function sellBranch(repo: Repo, user: User, id: unknown) {
  const b = (await sellBranches(repo, user)).find((x) => x.id === id);
  if (!b) throw new HttpError(403, 'Items cannot be sold at this branch, or it is outside your branch access');
  return b;
}

/** Items with the stock of the given branches. */
export async function listItems(repo: Repo, branches: string[]) {
  const [items, stock] = await Promise.all([
    repo.many<any>('item', '', [], "json_extract(data,'$.name') COLLATE NOCASE"),
    repo.db
      .prepare(`SELECT item_id, branch, qty FROM item_stock WHERE branch IN (${inList(branches)})`)
      .bind(...branches)
      .all<{ item_id: string; branch: string; qty: number }>(),
  ]);
  const by = new Map<string, Record<string, number>>();
  for (const s of stock.results || []) by.set(s.item_id, { ...(by.get(s.item_id) || {}), [s.branch]: s.qty });
  return items.map((i) => {
    const t = itemTax(i);
    return { ...i, cgstPct: t?.cgstPct ?? null, sgstPct: t?.sgstPct ?? null, stock: by.get(i.id) || {} };
  });
}

function readItem(body: any, user: User, old?: any) {
  const name = txt(body?.name, 120),
    sku = txt(body?.sku, 40).toUpperCase(),
    hsn = txt(body?.hsn, 12),
    price = r2(Number(body?.price));
  const reorder = body?.reorder === '' || body?.reorder == null ? 0 : whole(body.reorder);
  if (!name) throw new HttpError(422, 'Enter the item name', { field: 'name' });
  if (!/^[A-Z0-9][A-Z0-9._-]*$/.test(sku))
    throw new HttpError(422, 'SKU may use letters, digits, dot, dash and underscore', { field: 'sku' });
  if (!ITEM_CATS.includes(body?.cat)) throw new HttpError(422, 'Choose a category', { field: 'cat' });
  if (!/^(\d{4}|\d{6}|\d{8})$/.test(hsn)) throw new HttpError(422, 'HSN must be 4, 6 or 8 digits', { field: 'hsn' });
  if (!(price > 0 && price <= MAX_PRICE)) throw new HttpError(422, 'Enter a price above zero', { field: 'price' });
  if (!(reorder >= 0 && reorder <= MAX_QTY))
    throw new HttpError(422, 'Reorder level must be a whole number, 0 or more', { field: 'reorder' });
  // Only a System Administrator sets the GST of an item; anyone else keeps what is there (a new item has none yet)
  const tax =
    user.role === TAX_ROLE
      ? { cgstPct: rate(body?.cgstPct, 'cgstPct', 'CGST'), sgstPct: rate(body?.sgstPct, 'sgstPct', 'SGST') }
      : old
        ? 'cgstPct' in old
          ? { cgstPct: old.cgstPct ?? null, sgstPct: old.sgstPct ?? null }
          : {}
        : { cgstPct: null, sgstPct: null };
  return { name, sku, cat: body.cat as string, hsn, price, reorder, ...tax };
}
const saveItem = async (repo: Repo, stmts: D1PreparedStatement[]) => {
  try {
    await repo.db.batch(stmts);
  } catch (e) {
    if (failed(e, 'UNIQUE')) throw new HttpError(409, 'This SKU already exists', { field: 'sku' });
    throw e;
  }
};

export async function createItem(repo: Repo, user: User, body: any) {
  const d = readItem(body, user);
  const branches = await sellBranches(repo, user);
  if (!branches.length) throw new HttpError(403, 'You have no branch that sells items');
  const open: [string, number][] = branches.map((b) => {
    const raw = body?.open?.[b.id];
    const q = raw === '' || raw == null ? 0 : whole(raw);
    if (!(q >= 0 && q <= MAX_QTY))
      throw new HttpError(422, `Opening stock for ${b.name} must be a whole number, 0 or more`, {
        field: 'open_' + b.id,
      });
    return [b.id, q];
  });
  if (await repo.count('item', 'ref1=?', [d.sku]))
    throw new HttpError(409, 'This SKU already exists', { field: 'sku' });
  const item = { id: await repo.newId('item'), ...d, active: true };
  const stock = open.filter(([, q]) => q > 0);
  await saveItem(repo, [
    await repo.createStmt('item', item),
    ...stock.map(([b, q]) =>
      repo.db.prepare('INSERT INTO item_stock (item_id,branch,qty) VALUES (?,?,?)').bind(item.id, b, q),
    ),
    await auditStmt(
      repo,
      'Inventory item added',
      item.sku,
      `${item.name} · ${money(item.price, 'INR')} · ${taxNote(item)}${stock.length ? ' · opening stock ' + stock.map(([b, q]) => `${b} ${q}`).join(', ') : ''}`,
    ),
  ]);
  return item;
}

const taxNote = (i: any) => {
  const t = itemTax(i);
  return t ? `CGST ${t.cgstPct}% + SGST ${t.sgstPct}%` : 'GST not set yet';
};

export async function updateItem(repo: Repo, user: User, id: string, body: any) {
  const old = await repo.get<any>('item', id);
  if (!old) throw new HttpError(404, 'Item not found');
  const item = { ...old, ...readItem(body, user, old), active: body?.active !== false };
  const changed = ['name', 'sku', 'cat', 'hsn', 'price', 'reorder', 'active', 'cgstPct', 'sgstPct'].filter(
    (k) => old[k] !== item[k],
  );
  if (changed.length)
    await saveItem(repo, [
      await repo.putStmt('item', item),
      await auditStmt(
        repo,
        'Inventory item updated',
        item.sku,
        `${item.name} · ${changed.map((k) => `${k}: ${old[k]} → ${item[k]}`).join(', ')}`.slice(0, 500),
      ),
    ]);
  return item;
}

const stockOf = async (repo: Repo, item: string, branch: string) =>
  (
    await repo.db
      .prepare('SELECT qty FROM item_stock WHERE item_id=? AND branch=?')
      .bind(item, branch)
      .first<{ qty: number }>()
  )?.qty ?? 0;

/** Removes an item and its stock. Invoices keep their own copy of what was sold. */
export async function deleteItem(repo: Repo, id: string) {
  const item = await repo.get<any>('item', id);
  if (!item) throw new HttpError(404, 'Item not found');
  await repo.db.batch([
    repo.db.prepare("DELETE FROM docs WHERE type='item' AND id=?").bind(id),
    repo.db.prepare('DELETE FROM item_stock WHERE item_id=?').bind(id),
    await auditStmt(repo, 'Inventory item deleted', item.sku, `${item.name} · ${money(item.price, 'INR')}`),
  ]);
}

/** Stock received, or written off (damaged / lost). */
export async function adjustStock(repo: Repo, user: User, id: string, body: any) {
  const item = await repo.get<any>('item', id);
  if (!item) throw new HttpError(404, 'Item not found');
  const b = await sellBranch(repo, user, body?.branch);
  const add = body?.kind === 'add',
    qty = whole(body?.qty),
    note = txt(body?.note, 200);
  if (!add && body?.kind !== 'sub') throw new HttpError(422, 'Choose add or reduce', { field: 'kind' });
  if (!(qty >= 1 && qty <= MAX_QTY)) throw new HttpError(422, 'Enter a whole number of 1 or more', { field: 'qty' });
  const before = await stockOf(repo, id, b.id);
  if (!add && qty > before)
    throw new HttpError(409, `Cannot reduce by more than the current stock (${before})`, { field: 'qty' });
  try {
    await repo.db.batch([
      add
        ? repo.db
            .prepare(
              'INSERT INTO item_stock (item_id,branch,qty) VALUES (?,?,?) ON CONFLICT(item_id,branch) DO UPDATE SET qty=qty+excluded.qty',
            )
            .bind(id, b.id, qty)
        : repo.db.prepare('UPDATE item_stock SET qty=qty-? WHERE item_id=? AND branch=?').bind(qty, id, b.id),
      await auditStmt(
        repo,
        add ? 'Stock added' : 'Stock reduced',
        item.sku,
        `${item.name} · ${add ? '+' : '−'}${qty} at ${b.name}${note ? ' · ' + note : ''}`,
      ),
    ]);
  } catch (e) {
    if (failed(e, 'CHECK'))
      throw new HttpError(409, 'The stock changed meanwhile – check it and try again', { field: 'qty' });
    throw e;
  }
  return { qty: await stockOf(repo, id, b.id) };
}

/** One counter sale: takes the stock, gives the next invoice number and stores the invoice – all or nothing. */
export async function createSale(repo: Repo, user: User, body: any) {
  const key = String(body?.key || '');
  if (!/^[A-Za-z0-9-]{16,64}$/.test(key)) throw new HttpError(400, 'Missing checkout key');
  const b = await sellBranch(repo, user, body?.branch);
  const earlier = async () => (await repo.many<any>('sale', 'ref2=? AND owner=?', [key, user.id]))[0];
  const done = await earlier();
  if (done) return { sale: done, repeated: true };
  const gst = invoiceProblem(b);
  if (gst) throw new HttpError(409, gst);

  const qty = new Map<string, number>();
  const rows = Array.isArray(body?.lines) ? body.lines : [];
  if (!rows.length) throw new HttpError(422, 'Add at least one item to the cart');
  if (rows.length > MAX_LINES) throw new HttpError(422, `At most ${MAX_LINES} different items per invoice`);
  for (const r of rows) {
    const q = whole(r?.qty),
      id = String(r?.id);
    if (!(q >= 1 && q <= MAX_QTY)) throw new HttpError(422, 'Quantities must be whole numbers of 1 or more');
    qty.set(id, (qty.get(id) || 0) + q);
  }

  const name = txt(body?.customer?.name, 120),
    phone = txt(body?.customer?.phone, 24),
    stu = txt(body?.customer?.student, 40);
  if (!name) throw new HttpError(422, 'Enter the customer name for the invoice');
  if (phone && !/^\d{7,15}$/.test(phone.replace(/[+\s()-]/g, '')))
    throw new HttpError(422, 'Enter a valid phone number, or leave it blank');
  if (stu) {
    const s = await repo.get<any>('student', stu);
    if (!s || (s.branch !== b.id && !(await repo.count('enrollment', 'ref1=? AND branch=?', [stu, b.id]))))
      throw new HttpError(422, 'Choose a student of this branch');
  }
  const cfg = await repo.setting<any>('cfg');
  const method = String(body?.method || ''),
    ref = method === 'Cash' ? '' : txt(body?.ref, 80);
  if (!(cfg.pm || []).includes(method)) throw new HttpError(422, 'Choose a payment method');
  if (method !== 'Cash' && !ref) throw new HttpError(422, `A payment reference is required for ${method}`);

  const ids = [...qty.keys()];
  const items = new Map((await repo.many<any>('item', `id IN (${inList(ids)})`, ids)).map((i) => [i.id, i]));
  for (const id of ids)
    if (!items.get(id)?.active)
      throw new HttpError(409, `${items.get(id)?.name || 'An item'} is no longer for sale – remove it from the cart`);
  for (const id of ids)
    if (!itemTax(items.get(id)))
      throw new HttpError(
        409,
        `${items.get(id).name} has no GST rate yet – a System Administrator sets its CGST and SGST under Item Sell → Inventory`,
      );
  const shortage = async () => {
    for (const id of ids) {
      const left = await stockOf(repo, id, b.id);
      if (qty.get(id)! > left) return `${items.get(id).name}: only ${left} in stock at ${b.name}`;
    }
    return '';
  };
  const short = await shortage();
  if (short) throw new HttpError(409, short);

  const t = saleTotals(
    ids.map((id) => {
      const i = items.get(id);
      return {
        item: i.id as string,
        sku: i.sku as string,
        name: i.name as string,
        hsn: i.hsn as string,
        qty: qty.get(id)!,
        rate: i.price as number,
        ...itemTax(i)!,
      };
    }),
  );
  if (t.total > MAX_TOTAL) throw new HttpError(422, 'The total is too large for one invoice');
  // The customer pays what the screen showed: a price changed meanwhile must be seen first
  if (!(Math.abs(Number(body?.total) - t.total) < 0.005))
    throw new HttpError(
      409,
      `A price changed – the total is now ${money(t.total, 'INR')}. Check the cart and complete the sale again.`,
    );

  const at = nowIso(),
    fy = financialYear(at),
    seq = `sale_${b.id}_${fy}`,
    db = repo.db;
  const sc = String(b.gstin).slice(0, 2);
  await db.prepare('INSERT OR IGNORE INTO sequences (name,value) VALUES (?,1)').bind(seq).run();
  for (let attempt = 0; attempt < 8; attempt++) {
    const n = (await db.prepare('SELECT value FROM sequences WHERE name=?').bind(seq).first<{ value: number }>())!
      .value;
    // GST rules: a consecutive number per financial year, at most 16 characters
    const no = `${b.id}/${fy}/${String(n).padStart(4, '0')}`;
    const sale = {
      id: 'SL-' + no.replace(/\//g, '-'),
      no,
      branch: b.id,
      at,
      key,
      status: 'Paid',
      method,
      ref,
      by: user.id,
      byName: user.name,
      cust: { type: stu ? 'student' : 'walkin', stu, name, phone },
      lines: t.lines,
      // One rate for the whole invoice, or null when its items carry different rates (each line keeps its own)
      gstPct:
        new Set(t.lines.map((l) => l.cgstPct + l.sgstPct)).size === 1 ? t.lines[0].cgstPct + t.lines[0].sgstPct : null,
      taxable: t.taxable,
      cgst: t.cgst,
      sgst: t.sgst,
      total: t.total,
      words: inWords(t.total),
      // The seller as it was on the day: later changes to the branch do not rewrite an issued invoice
      seller: {
        name: b.name,
        address: txt(b.address, 300),
        phone: txt(b.phone, 40),
        email: txt(b.email, 120),
        gstin: b.gstin,
        sc,
        state: STATES[sc] || '',
      },
    };
    try {
      await db.batch([
        await repo.createStmt('sale', sale), // fails when another counter just took this number
        db.prepare('UPDATE sequences SET value=? WHERE name=? AND value=?').bind(n + 1, seq, n),
        ...ids.map((id) =>
          db.prepare('UPDATE item_stock SET qty=qty-? WHERE item_id=? AND branch=?').bind(qty.get(id), id, b.id),
        ),
        await auditStmt(
          repo,
          'Item sale recorded',
          no,
          `${money(t.total, 'INR')} · ${method} · ${name} · ${t.lines.length} item line(s)`,
        ),
      ]);
      return { sale, repeated: false };
    } catch (e) {
      if (failed(e, 'CHECK'))
        throw new HttpError(409, (await shortage()) || 'The stock changed meanwhile – check the cart and try again');
      if (!failed(e, 'UNIQUE')) throw e;
      const again = await earlier();
      if (again) return { sale: again, repeated: true };
    }
  }
  throw new HttpError(503, 'Many sales are being saved at the same moment – please try again');
}

export const SALES_MAX = 500;
/** Invoices of the given branches, newest first, with totals over everything that matches. */
export async function listSales(repo: Repo, branches: string[], q: string, days: { from?: string; to?: string } = {}) {
  const term = txt(q, 80).toLowerCase();
  const keys = ['no', 'cust.name', 'cust.phone', 'cust.stu', 'method', 'ref'];
  const binds: unknown[] = [...branches];
  let where = `branch IN (${inList(branches)})`;
  if (term) {
    where += ` AND (${keys.map((k) => `instr(lower(coalesce(json_extract(data,'$.${k}'),'')),?)>0`).join(' OR ')})`;
    binds.push(...keys.map(() => term));
  }
  const range = dateRange('at', days, 5.5); // invoices show India time
  where += range.sql.map((x) => ' AND ' + x).join('');
  binds.push(...range.binds);
  const [sales, sum] = await Promise.all([
    repo.many<any>('sale', where, binds, `at DESC, id DESC LIMIT ${SALES_MAX}`),
    repo.db
      .prepare(
        `SELECT COUNT(*) n, ${['taxable', 'cgst', 'sgst', 'total'].map((k) => `COALESCE(SUM(json_extract(data,'$.${k}')),0) ${k}`).join(', ')} FROM docs WHERE type='sale' AND ${where}`,
      )
      .bind(...binds)
      .first<any>(),
  ]);
  return { sales, count: sum.n, taxable: r2(sum.taxable), gst: r2(sum.cgst + sum.sgst), total: r2(sum.total) };
}
