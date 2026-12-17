// Helpdesk (right: helpdesk in Roles & Permissions – V see, C raise, E handle, D settings)
//   GET  /api/v1/helpdesk                     settings, the branches to raise for, and the tickets this user may see
//   GET  /api/v1/helpdesk/similar             the same issue at a branch (before raising a new ticket)
//   POST /api/v1/helpdesk/tickets             raise a ticket
//   GET  /api/v1/helpdesk/tickets/:id         one ticket with its activity
//   POST /api/v1/helpdesk/tickets/:id/action  assign, start, hold, resolve, close, reopen, cancel, comment
//   PUT  /api/v1/helpdesk/settings            SLA hours, areas, support teams
import { Hono, type Context } from 'hono';
import { requireAuth, need, can, type AppEnv } from '../lib/auth';
import { HttpError } from '../types';
import * as hd from '../domain/helpdesk';

export const helpdesk = new Hono<AppEnv>();
helpdesk.use('*', requireAuth);

const body = (c: Context<AppEnv>) =>
  c.req.json<any>().catch(() => {
    throw new HttpError(400, 'Invalid JSON body');
  });
async function start(c: Context<AppEnv>, cap: string) {
  need(c, 'helpdesk', cap);
  const repo = c.get('repo'),
    perms = c.get('perms'),
    cfg = await hd.helpdeskCfg(repo);
  return { repo, perms, cfg, v: hd.viewerOf(cfg, perms, c.get('user')) };
}

helpdesk.get('/', async (c) => {
  const { repo, perms, cfg, v } = await start(c, 'V');
  return c.json({
    cats: hd.HD_CATS,
    prios: hd.HD_PRIOS,
    roots: hd.HD_ROOTS,
    holds: hd.HD_HOLDS,
    days: hd.HD_DAYS,
    sla: cfg.sla,
    view: v.all ? 'all' : v.branches.length ? 'branch' : 'own',
    teams: v.teams,
    branches: await hd.raiseAt(repo, cfg, v.user),
    tickets: await hd.listTickets(repo, v),
    settings: can(perms, v.user, 'helpdesk', 'D') ? { ...cfg, teamNames: hd.HD_TEAMS } : null,
  });
});
helpdesk.get('/similar', async (c) => {
  const { repo, v } = await start(c, 'C');
  return c.json(await hd.similarTickets(repo, v.user, c.req.query()));
});
helpdesk.post('/tickets', async (c) => {
  const { repo, cfg, v } = await start(c, 'C');
  const r = await hd.raiseTicket(repo, cfg, v, await body(c));
  return c.json(r, r.repeated ? 200 : 201);
});
helpdesk.get('/tickets/:id', async (c) => {
  const { repo, cfg, perms, v } = await start(c, 'V');
  return c.json(await hd.getTicket(repo, cfg, perms, v, c.req.param('id')));
});
helpdesk.post('/tickets/:id/action', async (c) => {
  const { repo, cfg, perms, v } = await start(c, 'V');
  return c.json(await hd.actOnTicket(repo, cfg, perms, v, c.req.param('id'), await body(c)));
});
helpdesk.put('/settings', async (c) => {
  const { repo } = await start(c, 'D');
  return c.json(await hd.saveHelpdeskCfg(repo, await body(c)));
});
