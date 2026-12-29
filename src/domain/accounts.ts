// Accounts view: every money movement the accounts team needs, in one place and read-only.
//   • course payments (fee receipts) with the tax inside each payment – CGST / SGST for India, VAT for the UAE –
//     worked out exactly as on the invoice and receipt the parent gets (src/domain/billing-docs.ts)
//   • cancelled transactions (who cancelled, when, why) and refunds
//   • Item Sell invoices with their CGST / SGST per line
// Sandbox / test records are never included. Dates are the branch's own day (UAE +4 h, India +5:30).
import type { Repo } from '../lib/db';
import { inList } from '../lib/auth';
import { branchGst, r2 } from './core';
import { instStatus, addMonthsDay } from './terms';

const MAX_ROWS = 20000;
const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const offMin = (cur?: string, b?: any) =>
  cur === 'INR' ||
  String(b?.country || '')
    .toLowerCase()
    .startsWith('ind')
    ? 330
    : 240;
/** The branch's local day and time of a moment: ['2026-12-24', '24/12/2026 10:15']. */
function local(iso: string, off: number): [string, string] {
  const t = new Date(new Date(iso).getTime() + off * 6e4);
  if (!iso || isNaN(t.getTime())) return ['', ''];
  const p = (n: number) => String(n).padStart(2, '0');
  const day = `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
  return [
    day,
    `${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}/${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`,
  ];
}
/** A day window in UTC wide enough for every branch time zone; the exact local day is checked afterwards. */
function utcWindow(q: { from?: string; to?: string }) {
  const sql: string[] = [],
    binds: string[] = [];
  if (isDay(q.from)) {
    sql.push('at >= ?');
    binds.push(new Date(Date.parse(q.from + 'T00:00:00Z') - 864e5).toISOString());
  }
  if (isDay(q.to)) {
    sql.push('at < ?');
    binds.push(new Date(Date.parse(q.to + 'T00:00:00Z') + 2 * 864e5).toISOString());
  }
  return { sql, binds };
}
const inDays = (day: string, q: { from?: string; to?: string }) =>
  !!day && (!isDay(q.from) || day >= q.from) && (!isDay(q.to) || day <= q.to);

/** The tax inside one payment, in proportion to the enrolment total (payments are tax-inclusive). */
export function paymentTax(p: any, e: any, b: any) {
  const cur = p.cur || e?.cur || 'AED';
  const amt = r2(+p.amt || 0),
    total = r2(+e?.total || amt),
    tax = r2(+e?.tax || 0),
    subtotal = r2(total - tax);
  const share = total > 0 ? Math.min(1, amt / total) : 0;
  const ptax = r2(tax * share);
  const pct = subtotal > 0 && tax > 0 ? Math.round((tax / subtotal) * 10000) / 100 : 0;
  const india =
    String(b?.country || '')
      .toLowerCase()
      .startsWith('ind') || cur === 'INR';
  const out = { taxable: r2(amt - ptax), cgst: 0, sgst: 0, vat: 0, tax: ptax, taxPct: pct, cgstPct: 0, sgstPct: 0 };
  if (!(tax > 0)) return out;
  const g = branchGst(b) || (india ? { cgst: 1, sgst: 1 } : null);
  if (g) {
    const sum = g.cgst + g.sgst;
    const cg = r2((tax * g.cgst) / sum);
    out.cgst = r2(cg * share);
    out.sgst = r2(ptax - out.cgst);
    out.cgstPct = Number(((pct * g.cgst) / sum).toFixed(2));
    out.sgstPct = Number(((pct * g.sgst) / sum).toFixed(2));
  } else out.vat = ptax;
  return out;
}

export interface AccountsQuery {
  from?: string;
  to?: string;
  branch?: string;
}

export async function accountsData(repo: Repo, scope: string[], q: AccountsQuery) {
  const branches = q.branch ? scope.filter((b) => b === q.branch) : scope;
  const [allBranches, programs, staff] = await Promise.all([
    repo.many<any>('branch'),
    repo.many<any>('program'),
    repo.many<any>('staff'),
  ]);
  const bById = new Map(allBranches.map((b) => [b.id, b])),
    pName = new Map(programs.map((p) => [p.id, p.name])),
    sName = new Map(staff.map((s) => [s.id, s.name]));
  const who = (v: unknown) => (v ? sName.get(String(v)) || String(v) : '');
  const empty = { payments: [], cancelled: [], refunds: [], sales: [] };
  if (!branches.length) return { ...empty, branches: [], truncated: false };
  const B = inList(branches),
    w = utcWindow(q),
    W = w.sql.map((x) => ' AND ' + x).join('');

  // ---- course payments (and the cancelled ones) -------------------------------------------------
  const pays = await repo.many<any>(
    'payment',
    `is_test=0 AND branch IN (${B})${W}`,
    [...branches, ...w.binds],
    `at DESC, id DESC LIMIT ${MAX_ROWS + 1}`,
  );
  const enrIds = [...new Set(pays.map((p) => p.enr).filter(Boolean))],
    stuIds = new Set<string>(pays.map((p) => p.stu).filter(Boolean));
  const enr = new Map<string, any>();
  for (let i = 0; i < enrIds.length; i += 90) {
    const part = enrIds.slice(i, i + 90);
    for (const e of await repo.many<any>('enrollment', `id IN (${inList(part)})`, part)) enr.set(e.id, e);
  }
  // refunds of the enrolments in these branches (their own date range)
  const refunds = await repo.many<any>(
    'refund',
    `is_test=0 AND branch IN (${B})${W}`,
    [...branches, ...w.binds],
    `at DESC, id DESC LIMIT ${MAX_ROWS}`,
  );
  for (const r of refunds)
    if (r.enr && !enr.has(r.enr)) {
      const e = await repo.get<any>('enrollment', r.enr);
      if (e) enr.set(e.id, e);
    }
  for (const e of enr.values()) if (e.stu) stuIds.add(e.stu);
  const stu = new Map<string, any>();
  const sIds = [...stuIds];
  for (let i = 0; i < sIds.length; i += 90) {
    const part = sIds.slice(i, i + 90);
    for (const s of await repo.many<any>('student', `id IN (${inList(part)})`, part)) stu.set(s.id, s);
  }
  const stuName = (id: string) => {
    const s = stu.get(id);
    return s ? `${s.first || ''} ${s.last || ''}`.replace(/\s+/g, ' ').trim() : '';
  };
  const parentOf = (id: string) => ((stu.get(id)?.parents || [])[0] || {}).name || '';

  const payments: any[] = [],
    cancelled: any[] = [];
  for (const p of pays.slice(0, MAX_ROWS)) {
    const b = bById.get(p.branch),
      e = enr.get(p.enr),
      off = offMin(p.cur, b);
    const [day, when] = local(p.at, off);
    if (!inDays(day, q)) continue;
    const row = {
      id: p.id,
      receiptNo: p.rc || p.id,
      invoiceNo: e?.id ? 'INV-' + String(e.id).replace(/^EN-/, '') : 'INV-' + p.id,
      day,
      when,
      branch: p.branch,
      branchName: b?.name || p.branch,
      cur: p.cur || e?.cur || 'AED',
      studentId: p.stu || '',
      student: stuName(p.stu),
      parent: parentOf(p.stu),
      enrolment: p.enr || '',
      programme: e?.prog ? pName.get(e.prog) || e.prog : '',
      method: p.method || '',
      ref: p.ref && p.ref !== '—' ? p.ref : '',
      amount: r2(+p.amt || 0),
      ...paymentTax(p, e, b),
      gstin: b?.gstin || '',
      status: p.status || 'Recorded',
      by: who(p.by),
      cancel:
        p.status === 'Cancelled'
          ? {
              at: p.cancel?.at ? local(p.cancel.at, off)[1] : '',
              by: p.cancel?.by || '',
              reason: p.cancel?.reason || '',
              parentAware: p.cancel?.parentAware || '',
            }
          : null,
    };
    payments.push(row);
    if (row.cancel) cancelled.push(row);
  }

  const refundRows = refunds
    .map((r) => {
      const e = enr.get(r.enr),
        b = bById.get(e?.branch),
        off = offMin(e?.cur, b);
      const [day, when] = local(r.at, off);
      return {
        id: r.id,
        day,
        when,
        branch: e?.branch || '',
        branchName: b?.name || e?.branch || '',
        cur: e?.cur || 'AED',
        enrolment: r.enr || '',
        studentId: e?.stu || '',
        student: e?.stu ? stuName(e.stu) : '',
        programme: e?.prog ? pName.get(e.prog) || e.prog : '',
        amount: r2(+r.amt || 0),
        suggested: r.suggested == null ? null : r2(+r.suggested),
        rule: r.rule || '',
        reason: r.reason || '',
        status: r.status || '',
        by: r.by || who(r.byId),
      };
    })
    .filter((r) => inDays(r.day, q));

  // ---- Item Sell invoices ----------------------------------------------------------------------
  const saleDocs = await repo.many<any>(
    'sale',
    `is_test=0 AND branch IN (${B})${W}`,
    [...branches, ...w.binds],
    `at DESC, id DESC LIMIT ${MAX_ROWS}`,
  );
  const sales = saleDocs
    .map((s) => {
      const [day, when] = local(s.at, 330);
      // the invoice's tax by rate (items can carry different rates)
      const byRate = new Map<
        string,
        { cgstPct: number; sgstPct: number; taxable: number; cgst: number; sgst: number }
      >();
      for (const l of s.lines || []) {
        const cg = +l.cgstPct || 0,
          sg = +l.sgstPct || 0,
          k = `${cg}+${sg}`;
        const g = byRate.get(k) || { cgstPct: cg, sgstPct: sg, taxable: 0, cgst: 0, sgst: 0 };
        g.taxable = r2(g.taxable + (+l.taxable || 0));
        g.cgst = r2(g.cgst + (+l.cgst || 0));
        g.sgst = r2(g.sgst + (+l.sgst || 0));
        byRate.set(k, g);
      }
      return {
        id: s.id,
        invoiceNo: s.no,
        receiptNo: 'RC-' + String(s.no || '').replace(/\//g, '-'),
        day,
        when,
        branch: s.branch,
        branchName: s.seller?.name || bById.get(s.branch)?.name || s.branch,
        gstin: s.seller?.gstin || bById.get(s.branch)?.gstin || '',
        cur: 'INR',
        customer: s.cust?.name || '',
        customerType: s.cust?.type === 'student' ? 'Student' : 'Walk-in',
        studentId: s.cust?.stu || '',
        items: (s.lines || []).map((l: any) => `${l.qty} × ${l.name}`).join(', '),
        method: s.method || '',
        ref: s.ref || '',
        taxable: r2(+s.taxable || 0),
        cgst: r2(+s.cgst || 0),
        sgst: r2(+s.sgst || 0),
        total: r2(+s.total || 0),
        gstPct: s.gstPct ?? null,
        rates: [...byRate.values()],
        status: s.status || 'Paid',
        by: s.byName || who(s.by),
      };
    })
    .filter((s) => inDays(s.day, q));

  return {
    branches: branches.map((id) => ({ id, name: bById.get(id)?.name || id, cur: bById.get(id)?.cur || '' })),
    payments,
    cancelled,
    refunds: refundRows,
    sales,
    truncated: pays.length > MAX_ROWS,
  };
}

// ---- collections due: instalments still to be paid ----------------------------------------------
/** The furthest the list may look ahead: the last day of next month. */
export const duesLimit = (today: string) =>
  new Date(Date.parse(addMonthsDay(today.slice(0, 8) + '01', 2) + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);

/**
 * Every instalment not yet paid in full, of active and on-hold enrolments, due on or before `to` (overdue ones
 * included, whatever their date), worked out exactly like the overdue reminders (terms.ts instStatus).
 * `to` defaults to today and is never later than the end of next month. Sandbox / test enrolments are left out.
 */
export async function accountsDues(repo: Repo, scope: string[], q: { branch?: string; to?: string }, now = new Date()) {
  const branches = q.branch ? scope.filter((b) => b === q.branch) : scope;
  const uaeToday = local(now.toISOString(), 240)[0];
  const limit = duesLimit(uaeToday);
  const to = isDay(q.to) ? (q.to < uaeToday ? uaeToday : q.to > limit ? limit : q.to) : uaeToday;
  if (!branches.length) return { today: uaeToday, to, limit, rows: [] };
  const [allBranches, programs, cfg] = await Promise.all([
    repo.many<any>('branch'),
    repo.many<any>('program'),
    repo.setting<any>('cfg'),
  ]);
  const bById = new Map(allBranches.map((b) => [b.id, b])),
    pName = new Map(programs.map((p) => [p.id, p.name])),
    terms = new Map<string, any>((cfg?.payTerms || []).map((t: any) => [t.id, t]));
  const enrs = (
    await repo.many<any>(
      'enrollment',
      `is_test=0 AND branch IN (${inList(branches)}) AND status IN ('Active','On Hold')`,
      branches,
    )
  ).filter((e) => !e.sandboxSource && !e.uatCheckout && !e.uatFlow && +e.total > 0);

  type Due = { e: any; i: any; sch: any[]; k: number; today: string };
  const due: Due[] = [];
  for (const e of enrs) {
    const today = local(now.toISOString(), offMin(e.cur, bById.get(e.branch)))[0];
    const sch = instStatus(e, terms.get(e.term), today);
    sch.forEach((i, k) => {
      if (i.bal > 0.005 && i.st !== 'Closed' && i.due <= to) due.push({ e, i, sch, k, today });
    });
  }
  const stu = new Map<string, any>();
  const sIds = [...new Set(due.map((d) => d.e.stu).filter(Boolean))] as string[];
  for (let i = 0; i < sIds.length; i += 90) {
    const part = sIds.slice(i, i + 90);
    for (const s of await repo.many<any>('student', `id IN (${inList(part)})`, part)) stu.set(s.id, s);
  }
  const rows = due
    .map(({ e, i, sch, k, today }) => {
      const s = stu.get(e.stu) || {},
        p = (s.parents || [])[0] || {},
        b = bById.get(e.branch);
      return {
        key: e.id + '#' + i.n,
        enrolment: e.id,
        studentId: e.stu || '',
        student: `${s.first || ''} ${s.last || ''}`.replace(/\s+/g, ' ').trim() || e.stu || '',
        parent: p.name || '',
        mobile: p.mobile || '',
        branch: e.branch,
        branchName: b?.name || e.branch,
        programme: e.prog ? pName.get(e.prog) || e.prog : '',
        cur: e.cur || b?.cur || 'AED',
        n: i.n,
        of: sch.length,
        due: i.due,
        amount: r2(i.amt),
        toPay: r2(i.bal),
        next: sch[k + 1]?.due || '',
        totalFee: r2(+e.total || 0),
        paid: r2(+e.paid || 0),
        status:
          (String(i.st).startsWith('Overdue')
            ? 'Overdue'
            : i.due === today
              ? 'Due today'
              : i.due < today
                ? 'Due (in grace)'
                : 'Upcoming') + (i.paid > 0 ? ' (part paid)' : ''),
        overdue: String(i.st).startsWith('Overdue'),
        dueNow: i.due <= today,
      };
    })
    .sort((a, b) => a.due.localeCompare(b.due) || a.student.localeCompare(b.student));
  return { today: uaeToday, to, limit, rows };
}
