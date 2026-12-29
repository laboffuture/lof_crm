// B2B Engagement API (rights: b2b, b2b_quotes, b2b_setup – see src/domain/b2b.ts)
//   GET  /api/v1/b2b                         accounts, opportunities, quotations, log, day plan, setup (what the user may see)
//   POST /api/v1/b2b/accounts                new B2B lead (account + opportunity)
//   PUT  /api/v1/b2b/accounts/:id            change the account / opportunity (owner: Sales Head and above)
//   POST /api/v1/b2b/accounts/:id/contacts   add a contact
//   POST /api/v1/b2b/accounts/:id/logs       add to the communication log (a follow-up goes into the day plan)
//   POST /api/v1/b2b/opps/:id/stage          move to a stage {to, reason}
//   POST /api/v1/b2b/plans                   plan an activity
//   PUT  /api/v1/b2b/plans/:id               end-of-day status {status, result, date}
//   POST /api/v1/b2b/quotes                  new quotation / revision / draft change {opp|rev|edit, lines, disc, …, submit}
//   POST /api/v1/b2b/quotes/:id/status       approve, reject, mark sent, client accepted {to}
//   PUT  /api/v1/b2b/setup                   stages, rate card, discount limit, targets
import { Hono, type Context } from 'hono';
import { requireAuth, type AppEnv } from '../lib/auth';
import { HttpError } from '../types';
import {
  addContact,
  addLog,
  addPlan,
  b2bData,
  createAccount,
  quoteStatus,
  saveQuote,
  setStage,
  updateAccount,
  updatePlan,
  updateSetup,
  type B2BCtx,
} from '../domain/b2b';

export const b2b = new Hono<AppEnv>();
b2b.use('*', requireAuth);

const ctx = (c: Context<AppEnv>): B2BCtx => ({ repo: c.get('repo'), user: c.get('user'), perms: c.get('perms') });
const body = (c: Context<AppEnv>) =>
  c.req.json<any>().catch(() => {
    throw new HttpError(400, 'Invalid JSON body');
  });
const id = (c: Context<AppEnv>) => String(c.req.param('id') ?? '');

b2b.get('/', async (c) => {
  c.header('cache-control', 'no-store');
  return c.json(await b2bData(ctx(c)));
});
b2b.post('/accounts', async (c) => c.json(await createAccount(ctx(c), await body(c)), 201));
b2b.put('/accounts/:id', async (c) => c.json(await updateAccount(ctx(c), id(c), await body(c))));
b2b.post('/accounts/:id/contacts', async (c) => c.json(await addContact(ctx(c), id(c), await body(c))));
b2b.post('/accounts/:id/logs', async (c) => c.json(await addLog(ctx(c), id(c), await body(c))));
b2b.post('/opps/:id/stage', async (c) => c.json(await setStage(ctx(c), id(c), await body(c))));
b2b.post('/plans', async (c) => c.json(await addPlan(ctx(c), await body(c)), 201));
b2b.put('/plans/:id', async (c) => c.json(await updatePlan(ctx(c), id(c), await body(c))));
b2b.post('/quotes', async (c) => c.json(await saveQuote(ctx(c), await body(c)), 201));
b2b.post('/quotes/:id/status', async (c) => c.json(await quoteStatus(ctx(c), id(c), await body(c))));
b2b.put('/setup', async (c) => c.json(await updateSetup(ctx(c), await body(c))));
