// Helpdesk (right: helpdesk in Roles & Permissions – V see, C raise, E handle, D settings)
//   GET  /api/v1/helpdesk                     settings, the branches to raise for, and the tickets this user may see
//   GET  /api/v1/helpdesk/similar             the same issue at a branch (before raising a new ticket)
//   POST /api/v1/helpdesk/tickets             raise a ticket
//   GET  /api/v1/helpdesk/tickets/:id         one ticket with its activity
//   POST /api/v1/helpdesk/tickets/:id/action  assign (reassign), start, hold, resolve, close, reopen, cancel, recat, comment
//   POST /api/v1/helpdesk/tickets/:id/files   add an evidence file (raw body, name in x-file-name)
//   GET  /api/v1/helpdesk/tickets/:id/files/:file  open or download an evidence file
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
// Evidence: the file itself is the request body; its name is in x-file-name (URI-encoded)
helpdesk.post('/tickets/:id/files', async (c) => {
  const { repo, v } = await start(c, 'V');
  const size = Number(c.req.header('content-length') || 0);
  if (size > hd.HD_FILE_MAX) throw new HttpError(413, `Files can be at most ${hd.HD_FILE_MAX / 1024 / 1024} MB`);
  let name = '';
  try {
    name = decodeURIComponent(c.req.header('x-file-name') || '');
  } catch {
    throw new HttpError(400, 'Invalid file name');
  }
  let forStep = '';
  try {
    forStep = decodeURIComponent(c.req.header('x-file-for') || ''); // the step the evidence goes with, e.g. Reassign
  } catch {
    forStep = '';
  }
  const f = await hd.addTicketFile(repo, v, c.req.param('id'), name, await c.req.arrayBuffer(), forStep);
  return c.json({ file: f }, 201);
});
helpdesk.get('/tickets/:id/files/:file', async (c) => {
  const { repo, v } = await start(c, 'V');
  const { f, bytes, inline } = await hd.readTicketFile(repo, v, c.req.param('id'), c.req.param('file'));
  return new Response(bytes, {
    headers: {
      'content-type': f.type,
      'content-length': String(bytes.length),
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
      'cache-control': 'private, max-age=3600',
    },
  });
});
helpdesk.put('/settings', async (c) => {
  const { repo } = await start(c, 'D');
  return c.json(await hd.saveHelpdeskCfg(repo, await body(c)));
});
