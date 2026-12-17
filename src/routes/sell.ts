// Item Sell (rights: item_sales and inventory in Roles & Permissions; only the user's own INR branches)
//   GET  /api/v1/sell                        branches, items with stock
//   POST /api/v1/sell/sales                  complete a sale and issue the invoice
//   GET  /api/v1/sell/sales?branch=&q=       invoices and totals
//   GET  /api/v1/sell/sales/:id/invoice.pdf  the invoice as a PDF
//   POST /api/v1/sell/items                  add an item with its opening stock
//   PUT  /api/v1/sell/items/:id              change an item
//   DELETE /api/v1/sell/items/:id            delete an item and its stock
//   POST /api/v1/sell/items/:id/stock        add or reduce stock
import { Hono, type Context } from 'hono';
import { requireAuth, need, needScope, can, type AppEnv } from '../lib/auth';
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
  listItems,
  listSales,
  sellBranches,
  updateItem,
} from '../domain/item-sales';
import { itemInvoicePdf } from '../domain/item-invoice';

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

sell.get('/sales/:id/invoice.pdf', async (c) => {
  need(c, 'item_sales', 'V');
  const repo = c.get('repo');
  const s = await repo.get<any>('sale', c.req.param('id'));
  if (!s) throw new HttpError(404, 'Invoice not found');
  needScope(c, s.branch);
  const pdf = await itemInvoicePdf(s);
  await addAudit(repo, 'Item invoice PDF downloaded', s.no, s.cust.name);
  return new Response(new Uint8Array(pdf), {
    headers: {
      'content-type': 'application/pdf',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': `attachment; filename="Tax-Invoice-${s.no.replace(/\//g, '-')}.pdf"`,
    },
  });
});

sell.post('/items', async (c) => {
  need(c, 'inventory', 'C');
  return c.json({ item: await createItem(c.get('repo'), c.get('user'), await body(c)) }, 201);
});
sell.put('/items/:id', async (c) => {
  need(c, 'inventory', 'E');
  return c.json({ item: await updateItem(c.get('repo'), c.req.param('id'), await body(c)) });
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
