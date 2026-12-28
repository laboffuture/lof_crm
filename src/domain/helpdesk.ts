// Helpdesk: staff raise tickets, the team of the category handles them, and everyone gets the same report over the
// tickets they may see. Priority, routing, status changes and the SLA clock are decided here, never by the browser.
import type { Repo } from '../lib/db';
import { nowIso } from '../lib/db';
import { can, inList, staffBranches } from '../lib/auth';
import { indexFor } from '../lib/indexing';
import { HttpError, type User } from '../types';
import { addAudit, auditStmt, notify } from './core';

const H = 3600e3;
const DAY = 24 * H;
/** Closed tickets stay in the lists and reports this long; open ones always. */
export const HD_DAYS = 365;
export const HD_PRIOS = ['Critical', 'High', 'Medium', 'Low'] as const;
type Prio = (typeof HD_PRIOS)[number];
export const HD_OPEN = ['New', 'Assigned', 'In progress', 'On hold', 'Reopened'];
export const HD_ROOTS = [
  'Hardware failure',
  'Wear & tear',
  'Config / software',
  'User training',
  'Network / ISP',
  'Vendor delay',
  'Stock-out',
  'Access / permissions',
  'Process gap',
  'No fault found',
];
export const HD_HOLDS = [
  'Waiting for requester',
  'Waiting for vendor',
  'Waiting for approval',
  'Waiting for spare part',
];
const cat = (name: string, team: string, prio: Prio, ...subs: string[]) => ({ name, team, prio, subs });
export const HD_CATS: Record<string, ReturnType<typeof cat>> = {
  it: cat(
    'IT & Hardware',
    'IT & Platform',
    'Medium',
    'Workstation / PC',
    'Projector / display',
    'Network / Wi-Fi',
    'Printer / scanner',
    'Email & accounts',
  ),
  lms: cat(
    'LMS & Student Portal',
    'IT & Platform',
    'Medium',
    'Login / access',
    'Course content / SCORM',
    'Gamification / points',
    'Reports / progress',
  ),
  crm: cat(
    'CRM & Sales Tool',
    'IT & Platform',
    'Medium',
    'Access / permissions',
    'Lead / admission data',
    'Invoice / payment entry',
    'Slot booking',
  ),
  lab: cat(
    'Lab Equipment & Kits',
    'Operations & Labs',
    'High',
    'Robotics kit',
    '3D printer',
    'Drone / sensor',
    'Telescope / optics',
    'Tools & consumables',
  ),
  inv: cat(
    'Inventory & Stock',
    'Operations & Labs',
    'Medium',
    'DIY kit shortage',
    'Damaged stock',
    'Stock count mismatch',
  ),
  fac: cat(
    'Facilities & Maintenance',
    'Facilities',
    'Medium',
    'Air conditioning',
    'Electrical / lighting',
    'Plumbing',
    'Cleaning',
  ),
  fin: cat('Finance & Payments', 'Finance', 'Medium', 'Card machine / POS', 'Refund request', 'Invoice correction'),
  hr: cat('HR & Admin', 'HR & Admin', 'Low', 'Access card / keys', 'Leave / attendance', 'Asset request'),
  saf: cat(
    'Safety & Safeguarding',
    'Safeguarding',
    'High',
    'Student incident',
    'Equipment hazard',
    'Visitor / access concern',
  ),
};
export const HD_TEAMS = [...new Set(Object.values(HD_CATS).map((c) => c.team))];
const PRIVATE_CAT = 'saf'; // seen only by the requester, the assignee, the Safeguarding team and the all-branch roles
const DEFAULT_SLA: Record<Prio, number> = { Critical: 4, High: 8, Medium: 24, Low: 72 };
const DEFAULT_AREAS = ['Reception', 'Lab 1', 'Lab 2', 'Classroom', 'Store', 'Office'];

export interface HelpdeskCfg {
  sla: Record<Prio, number>;
  areas: Record<string, string[]>; // per branch; a branch without a list uses defaultAreas
  defaultAreas: string[];
  teams: Record<string, string[]>; // team → staff ids
}
export interface Viewer {
  user: User;
  all: boolean;
  branches: string[]; // branches whose tickets are visible
  teams: string[];
  edit: boolean;
}

const line = (v: unknown, n: number) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);
const para = (v: unknown, n: number) =>
  String(v ?? '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, n);
const bad = (field: string, message: string) => new HttpError(422, message, { field });

export async function helpdeskCfg(repo: Repo): Promise<HelpdeskCfg> {
  const s = await repo.setting<Partial<HelpdeskCfg>>('helpdesk');
  return {
    sla: { ...DEFAULT_SLA, ...(s.sla || {}) },
    areas: s.areas || {},
    defaultAreas: DEFAULT_AREAS,
    teams: Object.fromEntries(HD_TEAMS.map((t) => [t, s.teams?.[t] || []])),
  };
}
const areasOf = (cfg: HelpdeskCfg, branch: string) =>
  cfg.areas[branch]?.length ? cfg.areas[branch] : cfg.defaultAreas;

// ---------------------------------------------------------------- who sees and who handles
const ALL_VIEW = ['Management', 'System Administrator'];
const BRANCH_VIEW = ['Centre Administrator', 'Admissions Head', 'Reception'];
type Perms = Record<string, Record<string, string>>;

/** Management and System Administrator: everything. Branch roles: their branches. Counsellor: own tickets only.
 *  Members of a support team also see the tickets of their team. */
export function viewerOf(cfg: HelpdeskCfg, perms: Perms, user: User): Viewer {
  return {
    user,
    all: ALL_VIEW.includes(user.role),
    branches: BRANCH_VIEW.includes(user.role) ? user.scope : [],
    teams: HD_TEAMS.filter((t) => cfg.teams[t].includes(user.id)),
    edit: can(perms, user, 'helpdesk', 'E'),
  };
}
const inTeam = (v: Viewer, t: any) => v.teams.includes(HD_CATS[t.cat]?.team);
const inBranches = (v: Viewer, t: any) => t.cat !== PRIVATE_CAT && v.branches.includes(t.branch);
export const canSee = (v: Viewer, t: any) =>
  v.all || t.by === v.user.id || t.asg === v.user.id || inTeam(v, t) || inBranches(v, t);
export const canHandle = (v: Viewer, t: any) =>
  t.asg === v.user.id || inTeam(v, t) || (v.edit && (v.all || inBranches(v, t)));

/** Staff who may be given this ticket: the team, and everyone else who has the right to handle it. */
async function handlersOf(repo: Repo, cfg: HelpdeskCfg, perms: Perms, t: any) {
  const [staff, scope] = await Promise.all([repo.many<any>('staff'), repo.setting<Record<string, string[]>>('scope')]);
  const team = cfg.teams[HD_CATS[t.cat].team];
  return staff
    .filter((s) => s.status !== 'Inactive' && s.access !== 'Disabled' && !s.archived)
    .filter((s) => {
      const user: User = {
        id: s.id,
        name: s.name,
        role: s.role,
        branch: s.branch,
        email: '',
        scope: [...(Array.isArray(scope[s.id]) ? scope[s.id] : []), ...staffBranches(s)],
      };
      return can(perms, user, 'helpdesk', 'V') && canHandle(viewerOf(cfg, perms, user), { ...t, asg: null });
    })
    .map((s) => ({ id: s.id as string, name: s.name as string, role: s.role as string, team: team.includes(s.id) }))
    .sort((a, b) => Number(b.team) - Number(a.team) || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- SLA
/** Deadline in ms. Time on hold, and time waiting for the requester to check a fix that failed, does not count. */
export const dueAt = (cfg: HelpdeskCfg, t: any, now = Date.now()) =>
  Date.parse(t.at) +
  cfg.sla[t.prio as Prio] * H +
  (t.held || 0) +
  (t.status === 'On hold' && t.holdAt ? now - Date.parse(t.holdAt) : 0);

export function priorityFor(key: string, impact: unknown): Prio {
  const base = HD_CATS[key].prio;
  if (key === PRIVATE_CAT) return impact === 'block' ? 'Critical' : 'High';
  if (impact === 'block') return base === 'Low' ? 'Medium' : 'High';
  return impact === 'minor' ? 'Low' : base;
}

// ---------------------------------------------------------------- notifications
/** One notification per person, so that one reader does not mark it read for the others. */
async function tell(repo: Repo, ids: (string | null | undefined)[], t: any, text: string, sev = 'info') {
  for (const id of new Set(ids)) {
    if (!id) continue;
    try {
      await notify(repo, { type: 'helpdesk', sev, text, route: { page: 'hdTickets', open: t.id }, to: [id] });
    } catch (e) {
      console.error('helpdesk notification failed', t.id, e); // the ticket itself is saved
    }
  }
}
type Told = { to: (string | null | undefined)[]; text: string; sev?: string };
/** What an action tells people: each person once (the first line naming them), never the one who did it. */
async function tellAll(repo: Repo, t: any, actor: string, lines: Told[]) {
  const done = new Set<string>([actor]);
  for (const l of lines) {
    const to = l.to.filter((id): id is string => !!id && !done.has(id));
    to.forEach((id) => done.add(id));
    if (to.length) await tell(repo, to, t, l.text, l.sev);
  }
}
const staffWith = async (repo: Repo, role: string) =>
  (await repo.many<any>('staff', "owner=? AND status<>'Inactive'", [role]))
    .filter((s) => s.access !== 'Disabled')
    .map((s) => s.id as string);
const teamOrAdmins = async (repo: Repo, cfg: HelpdeskCfg, t: any) => {
  const team = cfg.teams[HD_CATS[t.cat].team];
  return team.length ? team : staffWith(repo, 'System Administrator');
};
/** Ticket in a notification; the subject of a safeguarding ticket is never repeated there. */
const label = (t: any) => `${t.id} · ${t.cat === PRIVATE_CAT ? HD_CATS[t.cat].name : t.title}`;

// ---------------------------------------------------------------- reading
const lite = ({ act: _act, desc: _desc, key: _key, files, ...t }: any) => ({ ...t, nf: files?.length || 0 });
const detail = (v: Viewer, t: any) => {
  const { key: _key, ...x } = t;
  return canHandle(v, t) ? x : { ...x, act: t.act.filter((e: any) => e.type !== 'note') };
};

export async function listTickets(repo: Repo, v: Viewer) {
  const binds: unknown[] = [...HD_OPEN, new Date(Date.now() - HD_DAYS * DAY).toISOString()];
  let where = `(status IN (${inList(HD_OPEN)}) OR at>=?)`;
  if (!v.all) {
    const cats = Object.keys(HD_CATS).filter((k) => v.teams.includes(HD_CATS[k].team));
    where += ` AND (owner=? OR ref1=? OR branch IN (${inList(v.branches)}) OR json_extract(data,'$.cat') IN (${inList(cats)}))`;
    binds.push(v.user.id, v.user.id, ...v.branches, ...cats);
  }
  return (await repo.many<any>('ticket', where, binds, 'at DESC, id DESC'))
    .filter((t) => canSee(v, t))
    .map((t) => ({ ...lite(t), mine: canHandle(v, t) }));
}

async function load(repo: Repo, v: Viewer, id: string) {
  const row = await repo.getRow('ticket', id);
  const t = row && JSON.parse(row.data);
  if (!t || !canSee(v, t)) throw new HttpError(404, 'Ticket not found');
  return { t, version: row.version as number };
}
export async function getTicket(repo: Repo, cfg: HelpdeskCfg, perms: Perms, v: Viewer, id: string) {
  const { t } = await load(repo, v, id);
  const mine = canHandle(v, t);
  return { ticket: { ...detail(v, t), mine }, assignees: mine ? await handlersOf(repo, cfg, perms, t) : [] };
}

const raiseBranches = async (repo: Repo, user: User) =>
  (await repo.many<any>('branch')).filter((b) => !b.archived && b.status !== 'Closed' && user.scope.includes(b.id));
export const raiseAt = async (repo: Repo, cfg: HelpdeskCfg, user: User) =>
  (await raiseBranches(repo, user)).map((b) => ({
    id: b.id as string,
    name: b.name as string,
    areas: areasOf(cfg, b.id),
  }));

/** Same issue at the same branch: what is open now and how often it came up. No names, subjects or safety tickets. */
export async function similarTickets(repo: Repo, user: User, q: Record<string, string>) {
  if (!q.branch || !user.scope.includes(q.branch)) throw new HttpError(403, 'Outside your branch access');
  if (!Object.hasOwn(HD_CATS, q.cat || '') || q.cat === PRIVATE_CAT) return { open: [], recent: 0 };
  const since = new Date(Date.now() - 30 * DAY).toISOString();
  const rows = (
    await repo.many<any>(
      'ticket',
      `branch=? AND json_extract(data,'$.cat')=? AND (status IN (${inList(HD_OPEN)}) OR at>=?)`,
      [q.branch, q.cat, ...HD_OPEN, since],
      'at DESC',
    )
  ).filter((t) => !t.problem && (!q.sub || t.sub === q.sub));
  return {
    open: rows
      .filter((t) => HD_OPEN.includes(t.status))
      .slice(0, 4)
      .map((t) => ({ id: t.id, sub: t.sub, area: t.area, status: t.status, at: t.at })),
    recent: rows.filter((t) => t.area === q.area && t.at >= since).length,
  };
}

// ---------------------------------------------------------------- raising
export async function raiseTicket(repo: Repo, cfg: HelpdeskCfg, v: Viewer, body: any) {
  const user = v.user,
    key = String(body?.key || '');
  if (!/^[A-Za-z0-9-]{16,64}$/.test(key)) throw new HttpError(400, 'Missing form key');
  const earlier = async () => (await repo.many<any>('ticket', 'ref2=? AND owner=?', [key, user.id]))[0];
  const done = await earlier();
  if (done) return { ticket: detail(v, done), repeated: true };

  const k = String(body?.cat || ''),
    c = Object.hasOwn(HD_CATS, k) ? HD_CATS[k] : null;
  if (!c) throw bad('cat', 'Choose a category');
  if (!c.subs.includes(body?.sub)) throw bad('sub', 'Choose a sub-category');
  const b = (await raiseBranches(repo, user)).find((x) => x.id === body?.branch);
  if (!b) throw bad('branch', 'Choose one of your branches');
  const problem = body?.problem === true;
  if (problem && !v.edit) throw new HttpError(403, `${user.role} cannot raise a problem ticket`);
  // A problem ticket keeps the area of the tickets it is about, even when that area was renamed since
  const area = line(body?.area, 60);
  if (!area || (!problem && !areasOf(cfg, b.id).includes(area))) throw bad('area', 'Choose the area');
  const title = line(body?.title, 120),
    desc = para(body?.desc, 4000);
  if (!title) throw bad('title', 'Add a short subject');
  if (desc.length < 10) throw bad('desc', 'Describe what happened in a sentence or two');

  const at = nowIso();
  const first =
    (problem ? 'Problem ticket raised from the repeat-issue report' : 'Ticket raised') + ', routed to ' + c.team;
  const t: any = {
    id: await repo.newId('ticket'),
    key,
    at,
    by: user.id,
    byName: user.name,
    byRole: user.role,
    branch: b.id,
    area,
    cat: k,
    sub: body.sub,
    title,
    desc,
    asset: line(body?.asset, 60),
    prio: problem ? 'High' : priorityFor(k, body?.impact),
    status: 'New',
    asg: null,
    asgName: '',
    resolvedAt: null,
    closedAt: null,
    root: '',
    reopens: 0,
    hold: '',
    holdAt: null,
    held: 0, // ms that do not count for the SLA
    warned: 0, // reminders already sent
    ...(problem ? { problem: true } : {}),
    act: [{ at, by: user.id, name: user.name, type: 'status', text: first }],
  };
  try {
    await repo.db.batch([
      await repo.createStmt('ticket', t),
      await auditStmt(repo, 'Helpdesk ticket raised', t.id, `${c.name} · ${b.name} · ${t.prio}`),
    ]);
  } catch (e) {
    const again = await earlier(); // the same form arrived twice at the same moment
    if (again) return { ticket: detail(v, again), repeated: true };
    throw e;
  }
  const team = (await teamOrAdmins(repo, cfg, t)).filter((id) => id !== user.id);
  const urgent = t.prio === 'Critical' || k === PRIVATE_CAT;
  await tell(repo, team, t, `New helpdesk ticket: ${label(t)} (${t.prio}, ${b.name})`, urgent ? 'crit' : 'info');
  return { ticket: detail(v, t), repeated: false };
}

// ---------------------------------------------------------------- handling
/** Saves only when nobody else changed the ticket since it was read. */
async function save(repo: Repo, t: any, version: number) {
  const c = indexFor('ticket', t);
  const r = await repo.db
    .prepare(
      "UPDATE docs SET status=?,ref1=?,data=?,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),updated_by=? WHERE type='ticket' AND id=? AND version=?",
    )
    .bind(c.status, c.ref1, JSON.stringify(t), repo.actor, t.id, version)
    .run();
  return (r.meta.changes ?? 0) > 0;
}

export async function actOnTicket(repo: Repo, cfg: HelpdeskCfg, perms: Perms, v: Viewer, id: string, body: any) {
  const { t, version } = await load(repo, v, id);
  const user = v.user,
    at = nowIso(),
    act = String(body?.do || ''),
    from = t.status as string;
  const handler = canHandle(v, t),
    requester = t.by === user.id;
  const log = (text: string, type = 'status') => t.act.push({ at, by: user.id, name: user.name, type, text });
  const only = (ok: boolean) => {
    if (!ok) throw new HttpError(403, 'You cannot do this on this ticket');
  };
  const when = (...st: string[]) => {
    if (!st.includes(from)) throw new HttpError(409, `The ticket is now "${from}" – reload it and try again`);
  };
  const endHold = () => {
    if (from === 'On hold' && t.holdAt) t.held = (t.held || 0) + (Date.parse(at) - Date.parse(t.holdAt));
    t.holdAt = null;
    t.hold = '';
  };
  const give = (p: { id: string; name: string }) => {
    t.asg = p.id;
    t.asgName = p.name;
    if (t.status === 'New') t.status = 'Assigned';
    log('Assigned to ' + p.name);
  };
  if (t.act.length >= 500) throw new HttpError(409, 'This ticket has too many entries – raise a new one');
  // Every action tells the people on the ticket (never the one who did it): the requester, the assignee, and whoever
  // else it concerns. Each line: who, what, how urgent.
  const told: Told[] = [];
  const say = (to: (string | null | undefined)[], text: string, sev?: string) => told.push({ to, text, sev });
  const by = ` by ${user.name}`;

  switch (act) {
    case 'assign': {
      only(handler);
      when(...HD_OPEN);
      const why = line(body?.note, 300);
      const before = { id: t.asg as string | null, name: t.asgName as string };
      if (!body?.to) {
        if (!t.asg) break;
        t.asg = null;
        t.asgName = '';
        if (from === 'Assigned') t.status = 'New';
        log('Unassigned' + (why ? ': ' + why : ''));
        say([before.id], `Helpdesk ticket taken off you${by}: ${label(t)}`);
        say([t.by], `Your helpdesk ticket is waiting for a new assignee: ${label(t)}`);
        break;
      }
      const p = (await handlersOf(repo, cfg, perms, t)).find((x) => x.id === body.to);
      if (!p) throw bad('to', 'This person cannot handle the ticket');
      if (p.id === t.asg) break;
      t.asg = p.id;
      t.asgName = p.name;
      if (t.status === 'New') t.status = 'Assigned';
      log(
        (before.id ? `Reassigned from ${before.name} to ${p.name}` : 'Assigned to ' + p.name) + (why ? ': ' + why : ''),
      );
      say([p.id], `Helpdesk ticket assigned to you${by}: ${label(t)} (${t.prio})${why ? ' – ' + why : ''}`);
      say([before.id], `Helpdesk ticket reassigned to ${p.name}${by}: ${label(t)}`);
      say([t.by], `Your helpdesk ticket is now with ${p.name}: ${label(t)}`);
      break;
    }
    case 'start':
      only(handler);
      when('New', 'Assigned', 'On hold', 'Reopened');
      if (!t.asg) give(user);
      endHold();
      t.status = 'In progress';
      log(from === 'On hold' ? 'Work resumed' : 'Work started');
      say([t.by], `Work ${from === 'On hold' ? 'resumed' : 'started'} on your helpdesk ticket${by}: ${label(t)}`);
      break;
    case 'hold':
      only(handler);
      when('Assigned', 'In progress', 'Reopened');
      if (!HD_HOLDS.includes(body?.reason)) throw bad('reason', 'Choose a reason');
      Object.assign(t, { status: 'On hold', hold: body.reason, holdAt: at });
      log('Put on hold: ' + t.hold);
      if (t.hold === HD_HOLDS[0]) say([t.by], `Helpdesk is waiting for you: ${label(t)}`, 'warn');
      else say([t.by], `Your helpdesk ticket is on hold (${t.hold}): ${label(t)}`);
      say([t.asg], `Helpdesk ticket put on hold${by}: ${label(t)}`);
      break;
    case 'resolve': {
      only(handler);
      when('In progress');
      if (!HD_ROOTS.includes(body?.root)) throw bad('root', 'Choose a root cause');
      const note = para(body?.note, 2000);
      if (!note) throw bad('note', 'Say what was done');
      Object.assign(t, { status: 'Resolved', resolvedAt: at, root: body.root });
      log(`Resolved. Root cause: ${t.root}. ${note}`);
      say([t.by], `Helpdesk ticket resolved – please confirm: ${label(t)}`, 'ok');
      say([t.asg], `Helpdesk ticket resolved${by}: ${label(t)}`, 'ok');
      break;
    }
    case 'close':
      only(handler || requester);
      when('Resolved');
      Object.assign(t, { status: 'Closed', closedAt: at });
      log(requester ? 'Requester confirmed and closed' : 'Closed');
      say([t.asg], `Helpdesk ticket closed${by}: ${label(t)}`, 'ok');
      say([t.by], `Your helpdesk ticket was closed${by}: ${label(t)}`, 'ok');
      break;
    case 'reopen': {
      only(handler || requester);
      when('Resolved');
      const why = para(body?.text, 2000);
      if (!why) throw bad('text', 'Say what is still wrong');
      t.held = (t.held || 0) + (Date.parse(at) - Date.parse(t.resolvedAt));
      Object.assign(t, { status: 'Reopened', resolvedAt: null, reopens: t.reopens + 1 });
      log('Reopened: ' + why);
      say(t.asg ? [t.asg] : await teamOrAdmins(repo, cfg, t), `Helpdesk ticket reopened${by}: ${label(t)}`, 'warn');
      say([t.by], `Your helpdesk ticket was reopened${by}: ${label(t)}`, 'warn');
      break;
    }
    case 'cancel':
      only(handler || (requester && from === 'New'));
      when(...HD_OPEN);
      endHold();
      Object.assign(t, { status: 'Cancelled', closedAt: at });
      log('Ticket cancelled');
      say([t.by], `Your helpdesk ticket was cancelled${by}: ${label(t)}`);
      say([t.asg], `Helpdesk ticket cancelled${by}: ${label(t)}`);
      break;
    case 'recat': {
      // The person handling it finds the ticket is in the wrong category: it moves, with the reason on record
      only(handler);
      when(...HD_OPEN);
      const k = String(body?.cat || ''),
        c = Object.hasOwn(HD_CATS, k) ? HD_CATS[k] : null;
      if (!c) throw bad('cat', 'Choose a category');
      if (!c.subs.includes(body?.sub)) throw bad('sub', 'Choose a sub-category');
      if (k === t.cat && body.sub === t.sub) throw bad('sub', 'This is already the category of the ticket');
      const why = para(body?.reason, 500);
      if (why.length < 3) throw bad('reason', 'Say why the category changes');
      const old = { cat: t.cat as string, sub: t.sub as string, team: HD_CATS[t.cat].team };
      t.cat = k;
      t.sub = body.sub;
      log(`Category changed from ${HD_CATS[old.cat].name} › ${old.sub} to ${c.name} › ${t.sub}. Reason: ${why}`);
      // A new team: the assignee keeps it only when allowed to handle tickets of the new category
      if (c.team !== old.team && t.asg && !(await handlersOf(repo, cfg, perms, t)).some((p) => p.id === t.asg)) {
        say([t.asg], `Helpdesk ticket moved to ${c.team} and taken off you: ${label(t)}`);
        log(`Unassigned from ${t.asgName}: the ticket moved to ${c.team}`);
        endHold();
        Object.assign(t, { asg: null, asgName: '', status: 'New' });
      }
      say(
        [t.by],
        `The category of your helpdesk ticket was changed to ${c.name} › ${t.sub}${by}: ${label(t)}. Reason: ${why}`,
        'warn',
      );
      if (c.team !== old.team)
        say(await teamOrAdmins(repo, cfg, t), `Helpdesk ticket moved to ${c.team}: ${label(t)} (${t.prio})`);
      say([t.asg], `Category of ${label(t)} changed to ${c.name} › ${t.sub}${by}`);
      break;
    }
    case 'comment': {
      when(...HD_OPEN, 'Resolved');
      const text = para(body?.text, 2000);
      if (!text) throw bad('text', 'Write a comment first');
      if (body?.internal) only(handler);
      log(text, body?.internal ? 'note' : 'comment');
      say(
        body?.internal ? [t.asg] : [t.by, t.asg],
        `New ${body?.internal ? 'internal note' : 'comment'}${by} on ${label(t)}`,
      );
      break;
    }
    default:
      throw new HttpError(400, 'Unknown action');
  }
  if (!(await save(repo, t, version)))
    throw new HttpError(409, 'Someone else changed this ticket meanwhile – reload it and try again');
  if (act !== 'comment')
    await addAudit(repo, 'Helpdesk ticket: ' + act, t.id, `${from} → ${t.status}${t.asgName ? ' · ' + t.asgName : ''}`);
  await tellAll(repo, t, user.id, told);
  // Handing a ticket to someone else can take it out of the own view
  if (!canSee(v, t)) return { ticket: null, assignees: [] };
  return getTicket(repo, cfg, perms, v, id);
}

// ---------------------------------------------------------------- evidence files
export const HD_FILE_MAX = 10 * 1024 * 1024; // bytes per file
export const HD_FILES_PER_TICKET = 20;
const PART = 1_000_000; // a D1 row holds at most 2 MB
/** The file types staff may attach, by extension. The type is decided here, never taken from the browser. */
export const HD_FILE_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  txt: 'text/plain',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
};
/** Shown in the browser itself; everything else is downloaded. */
const INLINE = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'video/mp4'];

/** The requester and everyone who may handle the ticket can add evidence while it is not closed or cancelled. */
/** Steps a piece of evidence can go with (shown in the ticket's activity). */
export const HD_FILE_STEPS = ['Reassign', 'Assign', 'Put on hold', 'Change category', 'Resolve', 'Close', 'Reopen', 'Comment'];
export async function addTicketFile(
  repo: Repo,
  v: Viewer,
  id: string,
  rawName: string,
  bytes: ArrayBuffer,
  forStep = '',
) {
  const { t, version } = await load(repo, v, id);
  const user = v.user;
  if (!(t.by === user.id || canHandle(v, t))) throw new HttpError(403, 'You cannot add files to this ticket');
  if (!HD_OPEN.includes(t.status) && t.status !== 'Resolved')
    throw new HttpError(409, `The ticket is "${t.status}" – files can no longer be added`);
  const name = line(rawName, 120).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  const ext = (name.match(/\.([a-z0-9]{1,5})$/i)?.[1] || '').toLowerCase();
  const type = HD_FILE_TYPES[ext];
  if (!name || !type)
    throw bad(
      'file',
      'Allowed: photos (JPG, PNG, WEBP, GIF, HEIC), PDF, Word, Excel, CSV, text and short MP4 / MOV videos',
    );
  if (!bytes.byteLength) throw bad('file', 'The file is empty');
  if (bytes.byteLength > HD_FILE_MAX) throw bad('file', `Files can be at most ${HD_FILE_MAX / 1024 / 1024} MB`);
  t.files = t.files || [];
  if (t.files.length >= HD_FILES_PER_TICKET)
    throw bad('file', `A ticket can hold at most ${HD_FILES_PER_TICKET} files`);

  const at = nowIso();
  const f = {
    id: `TF-${t.id}-${crypto.randomUUID().slice(0, 8)}`,
    name,
    type,
    size: bytes.byteLength,
    at,
    by: user.id,
    byName: user.name,
  };
  const parts: D1PreparedStatement[] = [];
  for (let n = 0, o = 0; o < bytes.byteLength; n++, o += PART)
    parts.push(
      repo.db
        .prepare('INSERT INTO ticket_file_parts (file, ticket, n, data) VALUES (?,?,?,?)')
        .bind(f.id, t.id, n, bytes.slice(o, o + PART)),
    );
  await repo.db.batch(parts);
  t.files.push(f);
  const step = HD_FILE_STEPS.includes(forStep) ? forStep : '';
  t.act.push({
    at,
    by: user.id,
    name: user.name,
    type: 'file',
    text: `Evidence added${step ? ' with ' + step.toLowerCase() : ''}: ${name}`,
    file: f.id,
    ...(step ? { step } : {}),
  });
  if (!(await save(repo, t, version))) {
    await repo.db.prepare('DELETE FROM ticket_file_parts WHERE file=?').bind(f.id).run();
    throw new HttpError(409, 'Someone else changed this ticket meanwhile – reload it and try again');
  }
  await addAudit(repo, 'Helpdesk evidence added', t.id, `${name} (${Math.ceil(f.size / 1024)} KB)`);
  await tellAll(repo, t, user.id, [
    { to: [t.by, t.asg], text: `${user.name} added evidence (${name}) to ${label(t)}` },
  ]);
  return f;
}

/** The file, for anyone who may see the ticket. */
export async function readTicketFile(repo: Repo, v: Viewer, id: string, fileId: string) {
  const { t } = await load(repo, v, id);
  const f = (t.files || []).find((x: any) => x.id === fileId);
  if (!f) throw new HttpError(404, 'File not found');
  const rows = await repo.db
    .prepare('SELECT data FROM ticket_file_parts WHERE file=? ORDER BY n')
    .bind(f.id)
    .all<{ data: ArrayBuffer | number[] }>();
  const parts = (rows.results || []).map((r) => new Uint8Array(r.data as ArrayBuffer));
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  if (out.length !== f.size) throw new HttpError(500, 'The file is incomplete');
  return { f, bytes: out, inline: INLINE.includes(f.type) };
}

// ---------------------------------------------------------------- settings
export async function saveHelpdeskCfg(repo: Repo, body: any) {
  const old = await helpdeskCfg(repo);
  const sla = { ...old.sla };
  for (const p of HD_PRIOS) {
    const n = Number(body?.sla?.[p] ?? sla[p]);
    if (!Number.isInteger(n) || n < 1 || n > 720) throw bad('sla_' + p, 'Whole hours, 1 to 720');
    sla[p] = n;
  }
  const [staff, branches] = await Promise.all([repo.many<any>('staff'), repo.many<any>('branch')]);
  const teams = { ...old.teams };
  for (const t of HD_TEAMS)
    if (Array.isArray(body?.teams?.[t])) teams[t] = staff.map((s) => s.id).filter((id) => body.teams[t].includes(id));
  const areas = { ...old.areas };
  for (const b of branches)
    if (Array.isArray(body?.areas?.[b.id])) {
      const list = [...new Set<string>(body.areas[b.id].map((a: unknown) => line(a, 60)).filter(Boolean))];
      if (list.length > 40) throw bad('areas_' + b.id, 'At most 40 areas per branch');
      areas[b.id] = list;
    }
  const summary = `SLA ${HD_PRIOS.map((p) => `${p} ${sla[p]} h`).join(', ')} · members: ${HD_TEAMS.map((t) => `${t} ${teams[t].length}`).join(', ')}`;
  await repo.db.batch([
    repo.putSettingStmt('helpdesk', { sla, areas, teams }),
    await auditStmt(repo, 'Helpdesk settings changed', 'Helpdesk', summary),
  ]);
  return helpdeskCfg(repo);
}

// ---------------------------------------------------------------- reminders (every 5 minutes, src/jobs.ts)
/** 75% of the target: the assignee. Target missed: the team. Twice the target: Management. Each once per ticket. */
export async function remindTickets(repo: Repo, now = Date.now()) {
  const cfg = await helpdeskCfg(repo);
  const rows = await repo.db
    .prepare(
      `SELECT data, version FROM docs WHERE type='ticket' AND status IN (${inList(HD_OPEN)}) AND status<>'On hold'`,
    )
    .bind(...HD_OPEN)
    .all<{ data: string; version: number }>();
  let sent = 0;
  for (const r of rows.results || []) {
    const t = JSON.parse(r.data),
      target = cfg.sla[t.prio as Prio] * H,
      used = 1 - (dueAt(cfg, t, now) - now) / target;
    const stage = used >= 2 ? 3 : used >= 1 ? 2 : used >= 0.75 ? 1 : 0;
    if (stage <= (t.warned || 0)) continue;
    t.warned = stage;
    if (!(await save(repo, t, r.version))) continue; // being edited right now: next run
    const team = await teamOrAdmins(repo, cfg, t);
    if (stage === 1)
      await tell(repo, t.asg ? [t.asg] : team, t, `Helpdesk ticket close to its deadline: ${label(t)}`, 'warn');
    else if (stage === 2) await tell(repo, [t.asg, ...team], t, `Helpdesk ticket overdue: ${label(t)}`, 'crit');
    else
      await tell(
        repo,
        await staffWith(repo, 'Management'),
        t,
        `Helpdesk ticket at twice its target time: ${label(t)}`,
        'crit',
      );
    sent++;
  }
  return sent;
}
