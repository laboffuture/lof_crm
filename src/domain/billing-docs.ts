// Invoice and receipt for a payment: the layout parents receive after paying (PDF attachments and the e-mail body)
// and the printable copy staff open from Payments. The invoice covers the enrolment (fee lines, tax, paid, due);
// the receipt confirms one payment with the payment history up to it. Both carry the Lab of Future logo.
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { Repo } from '../lib/db';
import { r2, branchGst } from './core';
import { instStatus } from './terms';
import { LOF_LOGO_PNG_B64, LOF_LOGO_SIZE } from '../assets/lof-logo';

export interface DocLine { desc: string; sub?: string; qty: number; unit: number; amount: number }
export interface GstSummary {
  taxable: number; cgstPct: number; cgst: number; sgstPct: number; sgst: number; total: number;
  paid: { taxable: number; cgst: number; sgst: number };
}
export interface BillingDoc {
  invoiceNo: string; receiptNo: string; issued: string; paidAt: string; due: string | null;
  bankTransactionId?: string;
  cur: string; lines: DocLine[]; subtotal: number; taxLabel: string; tax: number; total: number;
  /** Tax lines on the invoice: one line (VAT / GST), or CGST and SGST when the branch has GST set. */
  taxes: { label: string; amount: number }[];
  /** India: the CGST / SGST breakdown (rates and amounts), and the part of it included in this payment. */
  gst?: GstSummary | null;
  amountPaid: number; paidToDate: number; amountDue: number;
  from: { name: string; lines: string[] }; billTo: { name: string; lines: string[] };
  history: { method: string; at: string; amount: number; receiptNo: string; bankTransactionId?: string }[];
  student: string; studentId: string; enrolmentId: string; paymentId: string;
  /** Set when the transaction was cancelled: the documents keep their numbers and are marked Cancelled. */
  cancelled?: { at: string; reason: string } | null;
  sandbox?: boolean;
}

const day = (iso: string) => new Date(iso.length === 10 ? iso + 'T12:00:00Z' : iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Dubai' });
export const docMoney = (n: number, cur: string) => `${cur || 'AED'} ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clean = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
const real = (s: unknown) => { const v = clean(s); return v && v !== '—' && v !== '-' ? v : ''; };

/** Everything the invoice and receipt show for one payment (as it stood when that payment was made). */
export async function loadBillingDoc(repo: Repo, paymentId: string, projection?: { payment: any; enrollment: any; payments: any[] }): Promise<BillingDoc | null> {
  const p = projection?.payment ?? await repo.get<any>('payment', paymentId);
  if (!p) return null;
  const [e, s, b, programs, cfg] = await Promise.all([
    projection?.enrollment ?? (p.enr ? repo.get<any>('enrollment', p.enr) : null), p.stu ? repo.get<any>('student', p.stu) : null,
    repo.get<any>('branch', p.branch), repo.many<any>('program'), repo.setting<any>('cfg'),
  ]);
  const cur = p.cur || e?.cur || 'AED';
  const progName = (programs.find((x) => x.id === e?.prog) || { name: e?.prog || 'Programme' }).name;
  const enrolLine = [real(e?.pkg), e?.id ? 'Enrolment ' + e.id : ''].filter(Boolean).join(' · ');

  // Fee lines from the enrolment; an enrolment without a breakdown is one line for its total before tax
  const total = r2(+e?.total || +p.amt || 0), tax = r2(+e?.tax || 0);
  const lines: DocLine[] = [];
  if (e && +e.fee > 0) {
    lines.push({ desc: progName, sub: enrolLine, qty: 1, unit: r2(+e.fee), amount: r2(+e.fee) });
    if (+e.reg > 0) lines.push({ desc: 'Registration fee', sub: 'New students', qty: 1, unit: r2(+e.reg), amount: r2(+e.reg) });
    if (+e.disc > 0) {
      const d = e.discInfo || {};
      lines.push({ desc: 'Discount', sub: real(d.name || d.reason) || (d.type === '%' ? `${d.value}%` : ''), qty: 1, unit: -r2(+e.disc), amount: -r2(+e.disc) });
    }
  } else {
    lines.push({ desc: progName, sub: enrolLine, qty: 1, unit: r2(total - tax), amount: r2(total - tax) });
  }
  const subtotal = r2(lines.reduce((a, l) => a + l.amount, 0));
  const country = String(b?.country || '').toLowerCase();
  const rate = subtotal > 0 && tax > 0 ? Math.round((tax / subtotal) * 1000) / 10 : 0;
  const taxLabel = `${country.startsWith('ind') || cur === 'INR' ? 'GST' : 'VAT'}${rate ? ' ' + rate + '%' : ''}`;
  // Branch GST: the tax is shown as CGST and SGST (split by the branch's rates; an older enrolment charged at a
  // different total rate is split in the same proportion, with the rates it was actually charged at)
  let taxes = tax > 0 ? [{ label: taxLabel, amount: tax }] : [];
  let gst: GstSummary | null = null;
  // India: GST is always shown as CGST + SGST. Without rates on the branch it is split in equal halves.
  const india = country.startsWith('ind') || cur === 'INR';
  const g = branchGst(b) || (india ? { cgst: 1, sgst: 1 } : null);
  if (g && tax > 0) {
    const sum = g.cgst + g.sgst, eff = subtotal > 0 ? (tax / subtotal) * 100 : sum;
    const pct = (x: number) => Number(x.toFixed(2));
    const cgPct = pct((eff * g.cgst) / sum), sgPct = pct((eff * g.sgst) / sum);
    const cg = r2((tax * g.cgst) / sum), sg = r2(tax - cg);
    taxes = [{ label: `CGST ${cgPct}%`, amount: cg }, { label: `SGST ${sgPct}%`, amount: sg }];
    // The part of this payment that is GST (payments are tax-inclusive, in proportion to the total)
    const share = total > 0 ? Math.min(1, (+p.amt || 0) / total) : 0;
    const ptax = r2(tax * share), pcg = r2(cg * share);
    gst = { taxable: subtotal, cgstPct: cgPct, cgst: cg, sgstPct: sgPct, sgst: sg, total: tax,
      paid: { taxable: r2((+p.amt || 0) - ptax), cgst: pcg, sgst: r2(ptax - pcg) } };
  }

  // Payments on this enrolment up to and including this one
  const recorded = e ? await repo.many<any>('payment', 'ref1=? AND is_test=?', [e.id, p.test && !projection ? 1 : 0]) : [p];
  const all = [...recorded, ...(projection?.payments ?? [])].filter((x) => x.id === p.id || x.status !== 'Cancelled');
  const upto = all.filter((x) => (x.at || '') < (p.at || '') || (x.at === p.at && x.id <= p.id) || x.id === p.id)
    .sort((a, c) => String(a.at).localeCompare(String(c.at)) || String(a.id).localeCompare(String(c.id)));
  const paidToDate = r2(upto.reduce((a, x) => a + (+x.amt || 0), 0));
  const amountDue = Math.max(0, r2(total - paidToDate));

  // Next instalment due after this payment (or the enrolment date when there is no schedule)
  let due: string | null = null;
  if (amountDue > 0.005 && e) {
    const term = (cfg?.payTerms || []).find((t: any) => t.id === e.term);
    const next = instStatus({ ...e, paid: paidToDate }, term, new Date().toISOString().slice(0, 10)).find((i: any) => i.bal > 0.005);
    due = next?.due || e.date || null;
  }

  const parent = (s?.parents || [])[0] || {};
  const studentName = s ? clean(`${s.first || ''} ${s.last || ''}`) : '';
  const cityLine = [real(b?.city), real(b?.country)].filter(Boolean).join(', ');
  return {
    invoiceNo: e?.id ? 'INV-' + String(e.id).replace(/^EN-/, '') : 'INV-' + p.id, receiptNo: p.rc || p.id,
    issued: e?.date || p.at, paidAt: p.at, due, cur, lines, subtotal, taxLabel, tax, total, taxes, gst,
    bankTransactionId: p.gateway?.bankRef,
    amountPaid: r2(+p.amt || 0), paidToDate, amountDue,
    from: { name: 'Lab of Future', lines: [real(b?.name) ? clean(b.name) + ' branch' : '', real(b?.address), cityLine !== real(b?.address) ? cityLine : '', real(b?.phone), real(b?.email), real(b?.gstin) ? 'GSTIN: ' + clean(b.gstin) : '', real(b?.pan) ? 'PAN: ' + clean(b.pan) : ''].filter(Boolean) },
    billTo: { name: real(parent.name) || studentName || 'Parent / guardian', lines: [real(parent.email), real(parent.mobile), studentName ? `Student: ${studentName} (${s.id})` : ''].filter(Boolean) },
    history: upto.map((x) => ({
      method: clean(x.method) + (real(x.ref) && !/^(cash)$/i.test(clean(x.method)) ? ' · ' + clean(x.ref) : ''),
      at: x.at, amount: r2(+x.amt || 0), receiptNo: x.rc || x.id, bankTransactionId: x.gateway?.bankRef,
    })),
    student: studentName, studentId: s?.id || p.stu || '', enrolmentId: e?.id || '', paymentId: p.id,
    sandbox: !!p.test,
    cancelled: p.status === 'Cancelled' ? { at: p.cancel?.at || '', reason: clean(p.cancel?.reason) } : null,
  };
}

// ------------------------------------------------------------------------------------------------ PDF
const INK = rgb(0.06, 0.09, 0.16), MUTED = rgb(0.38, 0.42, 0.48), RULE = rgb(0.86, 0.88, 0.91);
const W = 595.28, H = 841.89, L = 48, R = W - 48;
const bankTransactionLabel = 'Bank transaction ID';
const historyColumns = [
  { title: 'Payment method', percent: 25, right: false },
  { title: bankTransactionLabel, percent: 19, right: false },
  { title: 'Date', percent: 19, right: false },
  { title: 'Amount paid', percent: 15, right: true },
  { title: 'Receipt number', percent: 22, right: true },
];
const historyValues = (h: BillingDoc['history'][number], cur: string) =>
  [h.method || '—', h.bankTransactionId || '—', day(h.at), docMoney(h.amount, cur), h.receiptNo];

/** Rows of the GST summary: the invoice, and on the receipt the GST included in this payment. */
const gstRows = (d: BillingDoc, kind: 'invoice' | 'receipt'): [string, number, number, number][] => {
  const g = d.gst!;
  const rows: [string, number, number, number][] = [['Invoice', g.taxable, g.cgst, g.sgst]];
  if (kind === 'receipt') rows.push(['This payment', g.paid.taxable, g.paid.cgst, g.paid.sgst]);
  return rows;
};

/** Draws an invoice or receipt and continues the payment history when it runs out of room. */
async function renderPdf(d: BillingDoc, kind: 'invoice' | 'receipt'): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${kind === 'invoice' ? 'Tax Invoice ' + d.invoiceNo : 'Receipt ' + d.receiptNo} – Lab of Future`);
  pdf.setAuthor('Lab of Future'); pdf.setCreator('Lab of Future CRM'); pdf.setProducer('Lab of Future CRM');
  let page = pdf.addPage([W, H]);
  const reg = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const logo = await pdf.embedPng(Uint8Array.from(atob(LOF_LOGO_PNG_B64), (ch) => ch.charCodeAt(0)));

  // Standard PDF fonts cover Western characters only; anything else prints as "?"
  const ok = new Map<string, boolean>();
  const fit = (f: PDFFont, s: string) => [...s].map((ch) => {
    if (!ok.has(ch)) { try { f.widthOfTextAtSize(ch, 10); f.encodeText(ch); ok.set(ch, true); } catch { ok.set(ch, false); } }
    return ok.get(ch) ? ch : '?';
  }).join('');
  // drawText uses glyph advances without kerning. Measure the same widths when fitting and aligning text.
  const widthAt = (f: PDFFont, s: string, size: number) =>
    [...s].reduce((width, ch) => width + f.widthOfTextAtSize(ch, size), 0);
  const text = (p: PDFPage, s: string, x: number, y: number, o: { f?: PDFFont; size?: number; color?: any; right?: boolean; max?: number } = {}) => {
    const f = o.f || reg, size = o.size || 9.5;
    let t = fit(f, s);
    if (o.max) while (t.length > 1 && widthAt(f, t, size) > o.max) t = t.slice(0, -2) + '…';
    p.drawText(t, { x: o.right ? x - widthAt(f, t, size) : x, y, size, font: f, color: o.color || INK });
  };
  const rule = (y: number, x1 = L, x2 = R, t = 0.6, color = RULE) => page.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness: t, color });
  const drawFooter = () => {
    const foot = kind === 'invoice'
      ? `Student ${d.student} (${d.studentId}) · ${d.enrolmentId}. Payments are confirmed with a receipt.`
      : `This receipt confirms payment received for ${d.student} (${d.studentId}). Payment ID ${d.paymentId}.`;
    rule(70); text(page, foot, L, 54, { size: 8, color: MUTED, max: R - L });
    text(page, 'Lab of Future · Be Curious', L, 40, { size: 8, color: MUTED });
  };

  // Logo top right. The invoice is a "Tax Invoice": its title is centred on its own line under the logo, with
  // "CANCELLED" under it when the payment was cancelled. The receipt keeps its title on the left, beside the logo.
  const lw = 170, lh = (lw * LOF_LOGO_SIZE.h) / LOF_LOGO_SIZE.w;
  page.drawImage(logo, { x: R - lw, y: H - 60 - lh, width: lw, height: lh });
  let y = H - 112;
  if (kind === 'invoice') {
    const title = 'Tax Invoice', ty = H - 60 - lh - 38;
    page.drawText(title, { x: (W - bold.widthOfTextAtSize(title, 24)) / 2, y: ty, size: 24, font: bold, color: INK });
    if (d.cancelled) page.drawText('CANCELLED', { x: (W - bold.widthOfTextAtSize('CANCELLED', 12)) / 2, y: ty - 20, size: 12, font: bold, color: rgb(0.71, 0.14, 0.09) });
    y = ty - (d.cancelled ? 50 : 36);
  } else {
    text(page, 'Receipt' + (d.cancelled ? ' – CANCELLED' : ''), L, H - 78, { f: bold, size: 24 });
  }

  if (d.sandbox) {
    text(page, 'SANDBOX TEST PAYMENT', L, y, { f: bold, size: 12 });
    y -= 24;
  }

  // Number and date block
  const meta = documentMeta(d, kind);
  const metaValueX = L + 98;
  for (const [k, v] of meta) {
    text(page, k, L, y, { f: bold, size: 9.5 });
    const width = widthAt(bold, fit(bold, v), 9.5);
    const size = width > R - metaValueX ? 9.5 * (R - metaValueX) / width : 9.5;
    text(page, v, metaValueX, y, { f: bold, size });
    y -= 15;
  }

  // From / Bill to
  y -= 22;
  const col = (x: number, head: string, name: string, lines: string[]) => {
    let yy = y; text(page, head, x, yy, { f: bold }); yy -= 17;
    if (name) { text(page, name, x, yy, { max: 230 }); yy -= 14; }
    for (const l of lines) { text(page, l, x, yy, { max: 230 }); yy -= 14; }
    return yy;
  };
  y = Math.min(col(L, d.from.name, '', d.from.lines), col(L + 270, 'Bill to', d.billTo.name, d.billTo.lines)) - 22;

  // Headline amount
  const headline = kind === 'invoice'
    ? d.amountDue > 0.005 ? `${docMoney(d.amountDue, d.cur)} due${d.due ? ' ' + day(d.due) : ''}` : `${docMoney(d.total, d.cur)} paid in full`
    : `${docMoney(d.amountPaid, d.cur)} paid on ${day(d.paidAt)}`;
  text(page, headline, L, y, { f: bold, size: 15 });
  y -= 40;

  // Items
  const cQty = 380, cUnit = 470;
  text(page, 'Description', L, y, { size: 8, color: MUTED }); text(page, 'Qty', cQty, y, { size: 8, color: MUTED, right: true });
  text(page, 'Unit price', cUnit, y, { size: 8, color: MUTED, right: true }); text(page, 'Amount', R, y, { size: 8, color: MUTED, right: true });
  y -= 7; rule(y, L, R, 0.9, INK); y -= 16;
  for (const l of d.lines) {
    text(page, l.desc, L, y, { max: 300 }); text(page, String(l.qty), cQty, y, { right: true });
    text(page, docMoney(l.unit, d.cur), cUnit, y, { right: true }); text(page, docMoney(l.amount, d.cur), R, y, { right: true });
    y -= 14;
    if (l.sub) { text(page, l.sub, L, y, { color: MUTED, max: 300 }); y -= 14; }
    y -= 6;
  }

  // Totals
  y -= 6;
  const tot: [string, string, boolean][] = [['Subtotal', docMoney(d.subtotal, d.cur), false]];
  for (const x of d.taxes || (d.tax > 0 ? [{ label: d.taxLabel, amount: d.tax }] : [])) tot.push([x.label, docMoney(x.amount, d.cur), false]);
  tot.push(['Total', docMoney(d.total, d.cur), false]);
  if (kind === 'invoice') { tot.push(['Amount paid', docMoney(d.paidToDate, d.cur), false]); tot.push(['Amount due', docMoney(d.amountDue, d.cur), true]); }
  else tot.push(['Amount paid', docMoney(d.amountPaid, d.cur), true]);
  const tx = 318;
  for (const [k, v, strong] of tot) {
    rule(y + 12, tx, R);
    text(page, k, tx, y, { f: strong ? bold : reg }); text(page, v, R, y, { f: strong ? bold : reg, right: true });
    y -= 19;
  }

  // GST summary (India): taxable value, CGST and SGST rates and amounts; the receipt adds this payment's share
  if (d.gst) {
    const g = d.gst, c = [235, 340, 445];
    y -= 18;
    text(page, 'GST summary', L, y, { f: bold, size: 12 }); y -= 22;
    const heads = ['Taxable value', `CGST @ ${g.cgstPct}%`, `SGST @ ${g.sgstPct}%`];
    heads.forEach((h, i) => text(page, h, c[i], y, { size: 8, color: MUTED, right: true }));
    text(page, 'Total GST', R, y, { size: 8, color: MUTED, right: true });
    y -= 7; rule(y, L, R, 0.9, INK); y -= 16;
    for (const [k, tv, cg, sg] of gstRows(d, kind)) {
      text(page, k, L, y, { max: 110 });
      text(page, docMoney(tv, d.cur), c[0], y, { right: true }); text(page, docMoney(cg, d.cur), c[1], y, { right: true });
      text(page, docMoney(sg, d.cur), c[2], y, { right: true }); text(page, docMoney(r2(cg + sg), d.cur), R, y, { right: true, f: bold });
      y -= 18;
    }
  }

  // Receipt: payment history
  if (kind === 'receipt' && d.history.length) {
    const fontSize = 9.5, lineHeight = 13, titleToRow = 53, minY = 90;
    let left = L;
    const columns = historyColumns.map((column, i) => {
      const end = left + (R - L) * column.percent / 100;
      const paddedLeft = left + (i ? 5 : 0);
      const paddedRight = end - (i < historyColumns.length - 1 ? 5 : 0);
      left = end;
      return { ...column, x: column.right ? paddedRight : paddedLeft, width: paddedRight - paddedLeft };
    });
    const wrapCell = (value: string, width: number) => {
      const lines: string[] = [];
      let rest = fit(reg, value);
      while (widthAt(reg, rest, fontSize) > width) {
        let end = 1;
        while (end < rest.length && widthAt(reg, rest.slice(0, end + 1), fontSize) <= width) end++;
        const space = rest.lastIndexOf(' ', end);
        if (space > 0) end = space;
        lines.push(rest.slice(0, end));
        rest = rest.slice(end).trimStart();
      }
      return [...lines, rest];
    };
    const drawHeading = () => {
      text(page, 'Payment history', L, y, { f: bold, size: 15 });
      for (const c of columns) text(page, c.title, c.x, y - 30, { size: 8, color: MUTED, right: c.right });
      rule(y - 37, L, R, 0.9, INK);
      y -= titleToRow;
    };
    y -= 26;
    let needsHeading = true;
    for (const h of d.history) {
      const cells = historyValues(h, d.cur).map((value, i) => wrapCell(value, columns[i].width));
      const rowHeight = (Math.max(...cells.map((lines) => lines.length)) - 1) * lineHeight;
      if (y - rowHeight - (needsHeading ? titleToRow : 0) < minY) {
        drawFooter();
        page = pdf.addPage([W, H]);
        y = H - 60;
        needsHeading = true;
      }
      if (needsHeading) {
        drawHeading();
        needsHeading = false;
      }
      cells.forEach((lines, i) => lines.forEach((line, j) => {
        const { x, right } = columns[i];
        text(page, line, x, y - j * lineHeight, { size: fontSize, right });
      }));
      y -= rowHeight + 18;
    }
  }

  drawFooter();
  return pdf.save();
}

export const invoicePdf = (d: BillingDoc) => renderPdf(d, 'invoice');
export const receiptPdf = (d: BillingDoc) => renderPdf(d, 'receipt');

/** File names for the two attachments. */
export const docFileNames = (d: BillingDoc) => ({
  invoice: `Tax-Invoice-${d.invoiceNo}.pdf`.replace(/[^\w.-]+/g, '-'),
  receipt: `Receipt-${d.receiptNo}.pdf`.replace(/[^\w.-]+/g, '-'),
});

// ------------------------------------------------------------------------------------------------ HTML
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export const logoDataUri = () => 'data:image/png;base64,' + LOF_LOGO_PNG_B64;

function documentMeta(d: BillingDoc, kind: 'invoice' | 'receipt'): [string, string][] {
  const rows: [string, string][] = [['Invoice number', d.invoiceNo]];
  if (kind === 'invoice') {
    rows.push(['Date of issue', day(d.issued)], ['Date due', d.amountDue > 0.005 && d.due ? day(d.due) : 'Paid in full']);
  } else {
    rows.push(['Receipt number', d.receiptNo], ['Date paid', day(d.paidAt)]);
  }
  if (d.bankTransactionId) rows.push([bankTransactionLabel, d.bankTransactionId]);
  return rows;
}

/** The invoice or receipt as HTML (e-mail-safe: tables and inline styles only). `logo` is a URL or data URI. */
export function docHtml(d: BillingDoc, kind: 'invoice' | 'receipt', logo: string) {
  const td = 'padding:8px 0;font-size:14px;color:#0f1729;vertical-align:top';
  const th = 'padding:0 0 6px;font-size:12px;color:#5f6b7a;font-weight:400;border-bottom:1px solid #0f1729';
  const meta = documentMeta(d, kind)
    .map(([k, v]) => `<tr><td style="padding:1px 18px 1px 0;font-size:13px;font-weight:700">${esc(k)}</td><td style="padding:1px 0;font-size:13px;font-weight:700">${esc(v)}</td></tr>`).join('');
  const block = (head: string, name: string, lines: string[]) =>
    `<div style="font-size:13px;font-weight:700;margin-bottom:6px">${esc(head)}</div>${name ? `<div style="font-size:13px;line-height:1.6">${esc(name)}</div>` : ''}${lines.map((l) => `<div style="font-size:13px;line-height:1.6">${esc(l)}</div>`).join('')}`;
  const headline = kind === 'invoice'
    ? d.amountDue > 0.005 ? `${docMoney(d.amountDue, d.cur)} due${d.due ? ' ' + day(d.due) : ''}` : `${docMoney(d.total, d.cur)} paid in full`
    : `${docMoney(d.amountPaid, d.cur)} paid on ${day(d.paidAt)}`;
  const items = d.lines.map((l) => `<tr><td style="${td}">${esc(l.desc)}${l.sub ? `<div style="color:#5f6b7a;font-size:13px">${esc(l.sub)}</div>` : ''}</td><td style="${td};text-align:right;white-space:nowrap;padding-left:10px">${l.qty}</td><td style="${td};text-align:right;white-space:nowrap;padding-left:10px">${esc(docMoney(l.unit, d.cur))}</td><td style="${td};text-align:right;white-space:nowrap;padding-left:10px">${esc(docMoney(l.amount, d.cur))}</td></tr>`).join('');
  const tot: [string, string, boolean][] = [['Subtotal', docMoney(d.subtotal, d.cur), false]];
  for (const x of d.taxes || (d.tax > 0 ? [{ label: d.taxLabel, amount: d.tax }] : [])) tot.push([x.label, docMoney(x.amount, d.cur), false]);
  tot.push(['Total', docMoney(d.total, d.cur), false]);
  if (kind === 'invoice') { tot.push(['Amount paid', docMoney(d.paidToDate, d.cur), false]); tot.push(['Amount due', docMoney(d.amountDue, d.cur), true]); }
  else tot.push(['Amount paid', docMoney(d.amountPaid, d.cur), true]);
  const totals = tot.map(([k, v, s]) => `<tr><td style="padding:5px 0;border-top:1px solid #e3e6eb;font-size:14px;${s ? 'font-weight:700' : ''}">${esc(k)}</td><td style="padding:5px 0;border-top:1px solid #e3e6eb;font-size:14px;text-align:right;white-space:nowrap;${s ? 'font-weight:700' : ''}">${esc(v)}</td></tr>`).join('');
  const r = `${td};text-align:right;white-space:nowrap;padding-left:10px`;
  const gstTable = d.gst
    ? `<div style="font-size:16px;font-weight:700;margin:28px 0 12px">GST summary</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr><th align="left" style="${th}"></th><th align="right" style="${th}">Taxable value</th><th align="right" style="${th}">CGST @ ${d.gst.cgstPct}%</th><th align="right" style="${th}">SGST @ ${d.gst.sgstPct}%</th><th align="right" style="${th}">Total GST</th></tr>${gstRows(d, kind).map(([k, tv, cg, sg]) => `<tr><td style="${td}">${esc(k)}</td><td style="${r}">${esc(docMoney(tv, d.cur))}</td><td style="${r}">${esc(docMoney(cg, d.cur))}</td><td style="${r}">${esc(docMoney(sg, d.cur))}</td><td style="${r};font-weight:700">${esc(docMoney(r2(cg + sg), d.cur))}</td></tr>`).join('')}</table>`
    : '';
  const historyHead = historyColumns.map(({ title, percent, right }) =>
    `<th width="${percent}%" align="${right ? 'right' : 'left'}" style="${th};padding-left:5px;padding-right:5px">${title}</th>`).join('');
  const history = kind === 'receipt' && d.history.length
    ? `<div style="font-size:20px;font-weight:700;margin:32px 0 14px">Payment history</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;table-layout:fixed">
<thead><tr>${historyHead}</tr></thead><tbody>${d.history.map((h) =>
  `<tr style="page-break-inside:avoid">${historyValues(h, d.cur).map((value, i) =>
    `<td align="${historyColumns[i].right ? 'right' : 'left'}" style="${td};padding-left:5px;padding-right:5px;overflow-wrap:anywhere;word-break:break-word">${esc(value)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : '';
  return `<div style="max-width:720px;margin:0 auto;background:#fff;padding:32px;font-family:Inter,Arial,Helvetica,sans-serif;color:#0f1729">
${kind === 'invoice'
    // Tax invoice: title centred across the page (an empty cell as wide as the logo balances it), "CANCELLED" under it
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="right" style="vertical-align:top"><img src="${esc(logo)}" alt="Lab of Future" width="190" style="display:block;width:190px;max-width:45vw;height:auto;border:0;margin-left:auto"></td></tr><tr><td align="center" style="padding-top:18px;font-size:30px;font-weight:700;text-align:center">Tax Invoice${d.cancelled ? '<div style="font-size:15px;color:#b42318;margin-top:4px">CANCELLED</div>' : ''}</td></tr></table>`
    : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="font-size:30px;font-weight:700;vertical-align:top">Receipt${d.cancelled ? ' – CANCELLED' : ''}</td><td align="right" style="vertical-align:top"><img src="${esc(logo)}" alt="Lab of Future" width="190" style="display:block;width:190px;max-width:45vw;height:auto;border:0"></td></tr></table>`}
${d.sandbox ? '<p style="font-weight:700">SANDBOX TEST PAYMENT</p>' : ''}
<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:22px">${meta}</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:28px"><tr><td width="50%" style="vertical-align:top;padding-right:12px">${block(d.from.name, '', d.from.lines)}</td><td width="50%" style="vertical-align:top">${block('Bill to', d.billTo.name, d.billTo.lines)}</td></tr></table>
<div style="font-size:20px;font-weight:700;margin:30px 0 26px">${esc(headline)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr><th align="left" style="${th}">Description</th><th align="right" style="${th}">Qty</th><th align="right" style="${th}">Unit price</th><th align="right" style="${th}">Amount</th></tr>${items}</table>
<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:14px 0 0 auto;width:100%;max-width:370px">${totals}</table>
${gstTable}${history}</div>`;
}

/** The payment e-mail: the template's message, the receipt, and a note that the PDFs are attached. */
export function paymentEmailHtml(message: string, d: BillingDoc, logo: string) {
  const msg = esc(message).replace(/\r?\n/g, '<br>');
  return `<div style="background:#f3f5f9;padding:24px 8px;font-family:Inter,Arial,Helvetica,sans-serif">
<div style="max-width:720px;margin:0 auto 16px;font-size:14px;line-height:1.6;color:#1b2633">${msg}</div>
${docHtml(d, 'receipt', logo)}
<div style="max-width:720px;margin:14px auto 0;font-size:12px;color:#5f6b7a">Your invoice and receipt are attached as PDF files.</div></div>`;
}
