// The GST invoice of an item sale as a PDF (Item Sell → Invoices → Download PDF).
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { LOF_LOGO_PNG_B64, LOF_LOGO_SIZE } from '../assets/lof-logo';

const INK = rgb(0.06, 0.09, 0.16),
  MUTED = rgb(0.38, 0.42, 0.48),
  RULE = rgb(0.86, 0.88, 0.91);
const W = 595.28,
  H = 841.89,
  L = 40,
  R = W - 40;
const amount = (n: number) =>
  Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function itemInvoicePdf(s: any): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Tax Invoice ${s.no} – Lab of Future`);
  pdf.setAuthor('Lab of Future');
  pdf.setCreator('Lab of Future CRM');
  pdf.setProducer('Lab of Future CRM');
  const reg = await pdf.embedFont(StandardFonts.Helvetica),
    bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const logo = await pdf.embedPng(Uint8Array.from(atob(LOF_LOGO_PNG_B64), (ch) => ch.charCodeAt(0)));
  let page: PDFPage = pdf.addPage([W, H]);

  // Standard PDF fonts cover Western characters only; anything else prints as "?"
  const fit = (f: PDFFont, t: string) =>
    [...t]
      .map((ch) => {
        try {
          f.encodeText(ch);
          return ch;
        } catch {
          return '?';
        }
      })
      .join('');
  const text = (
    t: string,
    x: number,
    y: number,
    o: { f?: PDFFont; size?: number; color?: any; right?: boolean; max?: number } = {},
  ) => {
    const f = o.f || reg,
      size = o.size || 9;
    let v = fit(f, t);
    if (o.max) while (v.length > 1 && f.widthOfTextAtSize(v, size) > o.max) v = v.slice(0, -2) + '…';
    page.drawText(v, { x: o.right ? x - f.widthOfTextAtSize(v, size) : x, y, size, font: f, color: o.color || INK });
  };
  const wrap = (t: string, max: number, f = reg, size = 9) => {
    const out: string[] = [];
    let cur = '';
    for (const w of fit(f, t).split(' ')) {
      if (cur && f.widthOfTextAtSize(cur + ' ' + w, size) > max) {
        out.push(cur);
        cur = w;
      } else cur = cur ? cur + ' ' + w : w;
    }
    return cur ? [...out, cur] : out;
  };
  const rule = (y: number, x1 = L, x2 = R, t = 0.6, color = RULE) =>
    page.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness: t, color });
  const when = new Date(s.at).toLocaleString('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const half = s.gstPct / 2;

  const lw = 150,
    lh = (lw * LOF_LOGO_SIZE.h) / LOF_LOGO_SIZE.w;
  page.drawImage(logo, { x: L, y: H - 44 - lh, width: lw, height: lh });
  text('TAX INVOICE', R, H - 62, { f: bold, size: 18, right: true });
  text(s.no, R, H - 80, { f: bold, size: 10, right: true });
  text(when, R, H - 94, { right: true });
  if (s.seller.state) text(`Place of supply: ${s.seller.state} (${s.seller.sc})`, R, H - 108, { right: true });

  let y = Math.min(H - 44 - lh, H - 108) - 26;
  const column = (x: number, head: string, rows: string[]) => {
    let yy = y;
    text(head, x, yy, { size: 8, color: MUTED });
    yy -= 14;
    rows.filter(Boolean).forEach((t, i) =>
      wrap(t, 235, i ? reg : bold).forEach((l) => {
        text(l, x, yy, { f: i ? reg : bold, max: 235 });
        yy -= 12;
      }),
    );
    return yy;
  };
  y =
    Math.min(
      column(L, 'Sold by', [
        'Lab of Future',
        `${s.seller.name} branch`,
        s.seller.address,
        s.seller.phone,
        s.seller.email,
        `GSTIN: ${s.seller.gstin}`,
      ]),
      column(L + 275, 'Billed to', [
        s.cust.name,
        s.cust.stu ? `Student ID: ${s.cust.stu}` : 'Walk-in customer',
        s.cust.phone,
        `Paid by ${s.method}${s.ref ? ` · Ref ${s.ref}` : ''}`,
        `Served by ${s.byName}`,
      ]),
    ) - 14;

  const cols = [228, 258, 314, 380, 437, 494]; // HSN · Qty · Rate · Taxable · CGST · SGST (right edges); Amount ends at R
  const head = () => {
    const o = { size: 7.5, color: MUTED };
    text('#', L, y, o);
    text('Item', L + 16, y, o);
    ['HSN', 'Qty', 'Rate', 'Taxable', `CGST ${half}%`, `SGST ${half}%`].forEach((h, i) =>
      text(h, cols[i], y, { ...o, right: true }),
    );
    text('Amount', R, y, { ...o, right: true });
    y -= 6;
    rule(y, L, R, 0.9, INK);
    y -= 14;
  };
  const room = (need: number) => {
    if (y > need) return false;
    page = pdf.addPage([W, H]);
    y = H - 50;
    text(`Tax Invoice ${s.no} (continued)`, L, y, { f: bold });
    y -= 24;
    return true;
  };
  head();
  s.lines.forEach((l: any, i: number) => {
    const name = wrap(l.name, 135, reg, 8.5);
    if (room(80 + name.length * 11)) head();
    text(String(i + 1), L, y, { size: 8.5 });
    [l.hsn, String(l.qty), amount(l.rate), amount(l.taxable), amount(l.cgst), amount(l.sgst)].forEach((v, k) =>
      text(v, cols[k], y, { size: 8.5, right: true }),
    );
    text(amount(l.amt), R, y, { size: 8.5, right: true });
    for (const part of name) {
      text(part, L + 16, y, { size: 8.5, max: 135 });
      y -= 11;
    }
    text(l.sku, L + 16, y, { size: 7, color: MUTED });
    y -= 9;
    rule(y);
    y -= 13;
  });

  room(190);
  y -= 4;
  const top = y,
    x = 350;
  for (const [k, v, strong] of [
    ['Taxable value', s.taxable],
    [`CGST @ ${half}%`, s.cgst],
    [`SGST @ ${half}%`, s.sgst],
    ['Total (INR)', s.total, true],
  ] as [string, number, boolean?][]) {
    if (strong) {
      rule(y + 11, x, R, 1, INK);
      y -= 3;
    }
    text(k, x, y, { f: strong ? bold : reg, size: strong ? 11 : 9 });
    text(amount(v), R, y, { f: strong ? bold : reg, size: strong ? 11 : 9, right: true });
    y -= 16;
  }
  text('Amount in words', L, top, { size: 8, color: MUTED });
  wrap(s.words, 280).forEach((l, i) => text(l, L, top - 13 - i * 12));

  rule(62);
  text(
    `GST charged at ${s.gstPct}% (CGST ${half}% + SGST ${half}%). This is a computer-generated invoice and does not require a signature.`,
    L,
    48,
    { size: 7.5, color: MUTED },
  );
  text('Lab of Future · Be Curious', L, 36, { size: 7.5, color: MUTED });
  return pdf.save();
}
