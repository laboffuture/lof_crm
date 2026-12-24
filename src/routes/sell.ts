// Item Sell (rights: item_sales and inventory in Roles & Permissions; only the user's own INR branches)
//   GET  /api/v1/sell                        branches, items with stock
//   POST /api/v1/sell/sales                  complete a sale and issue the invoice
//   GET  /api/v1/sell/sales?branch=&q=       invoices and totals
//   GET  /api/v1/sell/sales/:id/docs         the invoice and receipt as HTML (fee invoice / receipt layout)
//   GET  /api/v1/sell/sales/:id/receipt      printable receipt and invoice (browser print / save as PDF)
//   GET  /api/v1/sell/sales/:id/invoice.pdf  the invoice as a PDF (also receipt.pdf)
//   POST /api/v1/sell/items                  add an item with its opening stock
//   PUT  /api/v1/sell/items/:id              change an item
//   DELETE /api/v1/sell/items/:id            delete an item and its stock
//   POST /api/v1/sell/items/:id/stock        add or reduce stock
import { Hono, type Context } from 'hono';
import { requireAuth, need, needScope, needPayDocs, can, type AppEnv } from '../lib/auth';
import { HttpError } from '../types';
import { addAudit } from '../domain/core';
import {
  adjustStock,
  createItem,
  createSale,
  deleteItem,
  invoiceProblem,
  ITEM_CATS,
  ITEM_GST_PCT,
  TAX_ROLE,
  listItems,
  listSales,
  sellBranches,
  updateItem,
} from '../domain/item-sales';
import { docFileNames, docHtml, invoicePdf, receiptPdf } from '../domain/billing-docs';
import { saleBillingDoc } from '../domain/item-docs';
import { receiptPage } from './receipt';

export const sell = new Hono<AppEnv>();
sell.use('*', requireAuth);

const body = (c: Context<AppEnv>) =>
  c.req.json<any>().catch(() => {
    throw new HttpError(400, 'Invalid JSON body');
  });

sell.get('/', async (c) => {
  const u = c.get('user'),
    perms = c.get('perms');
  if (!can(perms, u, 'item_sales', 'V') && !can(perms, u, 'inventory', 'V'))
    throw new HttpError(403, `${u.role} cannot view items`);
  const repo = c.get('repo');
  const branches = await sellBranches(repo, u);
  return c.json({
    gstPct: ITEM_GST_PCT,
    taxRole: TAX_ROLE, // who sets the CGST / SGST of an item
    cats: ITEM_CATS,
    branches: branches.map((b) => ({ id: b.id, name: b.name, problem: invoiceProblem(b) })),
    items: await listItems(
      repo,
      branches.map((b) => b.id),
    ),
  });
});

sell.post('/sales', async (c) => {
  need(c, 'item_sales', 'C');
  const r = await createSale(c.get('repo'), c.get('user'), await body(c));
  return c.json(r, r.repeated ? 200 : 201);
});

sell.get('/sales', async (c) => {
  need(c, 'item_sales', 'V');
  const repo = c.get('repo');
  const own = c.get('user').scope,
    pick = c.req.query('branch'); // a closed branch keeps its invoices
  if (pick && !own.includes(pick)) throw new HttpError(403, 'Outside your branch access');
  return c.json(await listSales(repo, pick ? [pick] : own, c.req.query('q') || '', { from: c.req.query('from'), to: c.req.query('to') }));
});

async function saleOf(c: Context<AppEnv>) {
  needPayDocs(c, 'item_sales');
  const s = await c.get('repo').get<any>('sale', String(c.req.param('id') ?? ''));
  if (!s) throw new HttpError(404, 'Invoice not found');
  needScope(c, s.branch);
  return s;
}

// The invoice and receipt of a sale in the fee invoice / receipt layout (shown in the sale window)
sell.get('/sales/:id/docs', async (c) => {
  const d = saleBillingDoc(await saleOf(c));
  c.header('cache-control', 'no-store');
  return c.json({ invoice: docHtml(d, 'invoice', '/lof-logo.png'), receipt: docHtml(d, 'receipt', '/lof-logo.png') });
});

sell.get('/sales/:id/receipt', async (c) => {
  const s = await saleOf(c);
  await addAudit(c.get('repo'), 'Item receipt generated', s.no, s.cust.name);
  c.header(
    'content-security-policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  c.header('cache-control', 'no-store');
  return c.html(receiptPage(saleBillingDoc(s)));
});

sell.get('/sales/:id/:file{(?:invoice|receipt)\\.pdf}', async (c) => {
  const s = await saleOf(c);
  const d = saleBillingDoc(s);
  const kind: 'invoice' | 'receipt' = c.req.param('file').startsWith('invoice') ? 'invoice' : 'receipt';
  const pdf = kind === 'invoice' ? await invoicePdf(d) : await receiptPdf(d);
  await addAudit(
    c.get('repo'),
    kind === 'invoice' ? 'Item invoice PDF downloaded' : 'Item receipt PDF downloaded',
    s.no,
    s.cust.name,
  );
  return new Response(new Uint8Array(pdf), {
    headers: {
      'content-type': 'application/pdf',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': `attachment; filename="${docFileNames(d)[kind]}"`,
    },
  });
});

sell.post('/items', async (c) => {
  need(c, 'inventory', 'C');
  return c.json({ item: await createItem(c.get('repo'), c.get('user'), await body(c)) }, 201);
});
sell.put('/items/:id', async (c) => {
  need(c, 'inventory', 'E');
  return c.json({ item: await updateItem(c.get('repo'), c.get('user'), c.req.param('id'), await body(c)) });
});
sell.delete('/items/:id', async (c) => {
  need(c, 'inventory', 'D');
  await deleteItem(c.get('repo'), c.req.param('id'));
  return c.json({ ok: true });
});
sell.post('/items/:id/stock', async (c) => {
  need(c, 'inventory', 'E');
  return c.json(await adjustStock(c.get('repo'), c.get('user'), c.req.param('id'), await body(c)));
});
