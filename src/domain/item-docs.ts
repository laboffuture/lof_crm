// The invoice and receipt of an item sale, in the same layout as the fee invoice and fee receipt
// (src/domain/billing-docs.ts renders both). A sale is paid in full at the counter, so the receipt has one payment.
import { r2 } from './core';
import type { BillingDoc, GstSummary } from './billing-docs';

const clean = (s: unknown) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();

/** CGST / SGST rates of a sale line; invoices issued before rates were set per item used one rate for all lines. */
export const lineRates = (s: any, l: any) => ({
  cgstPct: Number(l.cgstPct ?? (s.gstPct ?? 18) / 2),
  sgstPct: Number(l.sgstPct ?? (s.gstPct ?? 18) / 2),
});

/** Receipt number of a sale: its invoice number with an RC prefix (one payment per sale). */
export const saleReceiptNo = (s: any) => 'RC-' + String(s.no).replace(/\//g, '-');

export function saleBillingDoc(s: any): BillingDoc {
  const cur = 'INR';
  const lines = (s.lines || []).map((l: any) => {
    const r = lineRates(s, l);
    return {
      desc: clean(l.name),
      sub: [
        `SKU ${clean(l.sku)}`,
        `HSN ${clean(l.hsn)}`,
        `GST ${r2(r.cgstPct + r.sgstPct)}% (CGST ${r.cgstPct}% + SGST ${r.sgstPct}%)`,
      ].join(' · '),
      qty: l.qty,
      unit: l.rate,
      amount: l.taxable,
    };
  });

  // Rate-wise GST: one row per CGST / SGST pair
  const byRate = new Map<string, { cgstPct: number; sgstPct: number; taxable: number; cgst: number; sgst: number }>();
  for (const l of s.lines || []) {
    const r = lineRates(s, l),
      k = `${r.cgstPct}|${r.sgstPct}`;
    const x = byRate.get(k) || { ...r, taxable: 0, cgst: 0, sgst: 0 };
    x.taxable = r2(x.taxable + l.taxable);
    x.cgst = r2(x.cgst + l.cgst);
    x.sgst = r2(x.sgst + l.sgst);
    byRate.set(k, x);
  }
  const rates = [...byRate.values()].sort((a, b) => b.cgstPct + b.sgstPct - (a.cgstPct + a.sgstPct));
  const one = rates.length === 1 ? rates[0] : null;
  const tax = r2(s.cgst + s.sgst);
  const gst: GstSummary = {
    taxable: s.taxable,
    cgstPct: one ? one.cgstPct : 0,
    cgst: s.cgst,
    sgstPct: one ? one.sgstPct : 0,
    sgst: s.sgst,
    total: tax,
    paid: { taxable: s.taxable, cgst: s.cgst, sgst: s.sgst },
    rates: one ? undefined : rates,
  };
  const taxes = one
    ? [
        { label: `CGST ${one.cgstPct}%`, amount: s.cgst },
        { label: `SGST ${one.sgstPct}%`, amount: s.sgst },
      ]
    : [
        { label: 'CGST', amount: s.cgst },
        { label: 'SGST', amount: s.sgst },
      ];

  const c = s.seller || {},
    u = s.cust || {};
  const receiptNo = saleReceiptNo(s);
  const method = clean(s.method) + (clean(s.ref) && !/^cash$/i.test(clean(s.method)) ? ' · ' + clean(s.ref) : '');
  return {
    invoiceNo: s.no,
    receiptNo,
    issued: s.at,
    paidAt: s.at,
    due: null,
    cur,
    lines,
    subtotal: s.taxable,
    taxLabel: 'GST',
    tax,
    total: s.total,
    taxes,
    gst,
    amountPaid: s.total,
    paidToDate: s.total,
    amountDue: 0,
    from: {
      name: 'Lab of Future',
      lines: [
        clean(c.name) ? clean(c.name) + ' branch' : '',
        clean(c.address),
        clean(c.phone),
        clean(c.email),
        clean(c.gstin) ? 'GSTIN: ' + clean(c.gstin) : '',
        c.state ? `Place of supply: ${c.state} (${c.sc})` : '',
      ].filter(Boolean),
    },
    billTo: {
      name: clean(u.name) || 'Customer',
      lines: [clean(u.phone), u.stu ? `Student ID: ${clean(u.stu)}` : 'Walk-in customer'].filter(Boolean),
    },
    history: [{ method, at: s.at, amount: s.total, receiptNo }],
    student: clean(u.name),
    studentId: clean(u.stu),
    enrolmentId: '',
    paymentId: s.id,
    sandbox: false,
    cancelled: null,
    footer: {
      invoice: `${clean(s.words)}. Served by ${clean(s.byName)}.`,
      receipt: `This receipt confirms payment received for item sale ${s.no} (${clean(u.name)}). Served by ${clean(s.byName)}.`,
    },
  };
}
