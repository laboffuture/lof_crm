import { Hono, type Context } from 'hono';
import {
  requireAuth,
  need,
  needScope,
  needPayDocs,
  inList,
  can,
  canReviewUnroutedWebsiteLead,
  leadScopeSql,
  staffBranches,
  type AppEnv,
} from '../lib/auth';
import { allow } from '../lib/ratelimit';
import { nowIso } from '../lib/db';
import { EXACT_SEQS, BLOCK_SEQS } from '../lib/indexing';
import { HttpError } from '../types';
import { bootstrap } from '../sync/bootstrap';
import { applySync } from '../sync/sync';
import {
  createLead,
  findDup,
  addAudit,
  addEv,
  money,
  r2,
  dayKey,
  feeFor,
  notify,
  recalcEnrollment,
  callBlocked,
} from '../domain/core';
import { dateRange } from '../lib/date-range';
import { instStatus, refundCalc, daysBetween, lmsEnrolPayload, lmsMissing, lmsParentDetails } from '../domain/terms';
import {
  createPaymentLink,
  createOppPaymentLink,
  createWalkInPaymentLink,
  walkInLinkDraft,
  canShareOppLink,
  processSync,
  payLinkUrl,
  linkExpired,
  markLinkSent,
  sendToParent,
} from '../domain/workflows';
import { catalogue, LmsError, studentLookup } from '../integrations/lms';
import { prepareLmsOrder, studentEmailKey } from '../domain/lms-orders';
import { sandboxIdentity } from '../domain/sandbox-checkout';
import { dispatch } from '../jobs';
import { modeFor, writeLog } from '../integrations/base';
import { sandboxPaymentRecords, sandboxPaymentViewEnabled } from '../domain/easebuzz-payments';
import { clickToCall } from '../integrations/exotel';
import { gupshupPaymentTemplates, sendGupshupPaymentLink, sendGupshupTemplate } from '../integrations/gupshup';
import { waNumber } from '../integrations/whatsapp';
import { receiptPage } from './receipt';
import { loadBillingDoc, invoicePdf, receiptPdf, docFileNames } from '../domain/billing-docs';
import { importLeads, IMPORT_MAX } from '../domain/lead-import';
import { exportLeads, bulkUpdateLeads, EXPORT_MAX, UPDATE_MAX } from '../domain/lead-bulk-update';
import type { CommEntry } from '../domain/lead-comm-log';
import { accountsData, accountsDues } from '../domain/accounts';

export const api = new Hono<AppEnv>();
api.use('*', requireAuth);

const wait = (c: any) => (p: Promise<unknown>) => c.executionCtx.waitUntil(p);

// ------------------------------------------------------------------ state for the screens
api.get('/bootstrap', async (c) => c.json(await bootstrap(c.env, c.get('repo'), c.get('user'), c.get('perms'))));

api.put('/sync', async (c) => {
  const raw = await c.req.text();
  if (raw.length > 2_000_000) throw new HttpError(413, 'Too much data in one save');
  let body: { changes?: any[]; settings?: any[] };
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  if ((body.changes?.length || 0) > 500) throw new HttpError(413, 'Too many changes in one batch');
  const r = await applySync(
    c.env,
    c.get('repo'),
    c.get('user'),
    c.get('perms'),
    body.changes || [],
    body.settings || [],
  );
  if (!r.ok) return c.json({ ok: false, error: r.rejected.map((x) => x.reason).join('; '), rejected: r.rejected }, 409);
  await dispatch(c.env, wait(c), r.jobs);
  return c.json({ ok: true, docs: r.docs, notices: r.notices, settings: r.settings, jobs: r.jobs.length });
});

api.post('/seq/claim', async (c) => {
  if (!(await allow(c.env, 'seq:' + c.get('user').id, 120, 60))) throw new HttpError(429, 'Too many requests');
  const { name, expect } = await c.req.json<{ name: string; expect: number }>();
  if (!EXACT_SEQS.includes(name)) throw new HttpError(400, 'Unknown sequence');
  return c.json(await c.get('repo').claim(name, +expect));
});
api.post('/seq/block', async (c) => {
  if (!(await allow(c.env, 'seqb:' + c.get('user').id, 60, 60))) throw new HttpError(429, 'Too many requests');
  const { name, size } = await c.req.json<{ name: string; size?: number }>();
  if (!BLOCK_SEQS.includes(name)) throw new HttpError(400, 'Unknown sequence');
  const n = Math.min(Math.max(+(size || 20), 1), 100);
  return c.json({ start: await c.get('repo').block(name, n), size: n });
});

// ------------------------------------------------------------------ helpers
const page = (c: any) => ({
  limit: Math.min(Math.max(Math.floor(+(c.req.query('limit') || 50)) || 50, 1), 200),
  offset: Math.max(Math.floor(+(c.req.query('offset') || 0)) || 0, 0),
});
async function list(c: any, type: string, where: string[], binds: unknown[], order = 'at DESC') {
  const { limit, offset } = page(c);
  const w = where.length ? ' AND ' + where.join(' AND ') : '';
  const total = await c.env.DB.prepare(`SELECT COUNT(*) n FROM docs WHERE type=?${w}`)
    .bind(type, ...binds)
    .first();
  const r = await c.env.DB.prepare(`SELECT data FROM docs WHERE type=?${w} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .bind(type, ...binds, limit, offset)
    .all();
  return { total: total?.n ?? 0, limit, offset, items: (r.results || []).map((x: any) => JSON.parse(x.data)) };
}
const scopeWhere = (c: any, col = 'branch') => {
  const sc = c.get('user').scope;
  return { sql: `${col} IN (${inList(sc)})`, binds: sc };
};

// ------------------------------------------------------------------ leads
api.get('/leads', async (c) => {
  need(c, 'leads', 'V');
  const user = c.get('user');
  const where = [leadScopeSql(user)],
    binds: unknown[] = [...user.scope];
  const q = c.req.query();
  if (q.status) {
    where.push('status=?');
    binds.push(q.status);
  }
  if (q.branch) {
    if (!['Management', 'System Administrator'].includes(c.get('user').role)) {
      if (!c.get('user').scope.includes(q.branch)) {
        throw new HttpError(403, 'Branch selection is restricted to System Administrators and Management');
      }
    }
    where.push('branch=?');
    binds.push(q.branch);
  }
  if (q.counsellor) {
    where.push('owner=?');
    binds.push(q.counsellor);
  }
  if (q.category) {
    where.push("json_extract(data,'$.cat')=?");
    binds.push(q.category);
  }
  if (q.source) {
    where.push("json_extract(data,'$.src')=?");
    binds.push(q.source);
  }
  if (q.from) {
    where.push('at>=?');
    binds.push(q.from);
  }
  if (q.to) {
    where.push('at<=?');
    binds.push(q.to + 'T23:59:59Z');
  }
  if (q.q) {
    where.push('(id LIKE ? OR data LIKE ?)');
    binds.push(`%${q.q}%`, `%${q.q}%`);
  }
  return c.json(await list(c, 'lead', where, binds));
});

api.get('/leads/:id', async (c) => {
  need(c, 'leads', 'V');
  const repo = c.get('repo');
  const l = await repo.get<any>('lead', c.req.param('id'));
  if (!l) throw new HttpError(404, 'Lead not found');
  if (!canReviewUnroutedWebsiteLead(c.get('user'), l)) needScope(c, l.branch);
  const [tasks, calls, comms, opps] = await Promise.all(
    ['task', 'call', 'comm', 'opp'].map((t) => repo.many(t, 'ref1=?', [l.id], 'at')),
  );
  return c.json({ lead: l, tasks, calls, comms, opportunities: opps });
});

/**
 * Remarks on a communication with a lead (a call, WhatsApp or e-mail, sent or received). They can be written or
 * changed until 24 hours after the communication; after that the record is closed for remarks.
 */
export const REMARK_HOURS = 24;
api.post('/leads/:id/remarks', async (c) => {
  const u = c.get('user');
  if (!(can(c.get('perms'), u, 'leads', 'E') || can(c.get('perms'), u, 'leads', 'C')))
    throw new HttpError(403, `${u.role} cannot add communication remarks`);
  const repo = c.get('repo');
  const lead = await repo.get<any>('lead', c.req.param('id'));
  if (!lead) throw new HttpError(404, 'Lead not found');
  needScope(c, lead.branch);
  const body = await c.req.json<{ kind?: string; rec?: string; text?: string }>().catch(() => ({}) as any);
  const type = body.kind === 'call' ? 'call' : body.kind === 'comm' ? 'comm' : '';
  if (!type) throw new HttpError(400, 'kind must be call or comm');
  const rec = await repo.get<any>(type, String(body.rec || ''));
  if (!rec || rec.lead !== lead.id) throw new HttpError(404, 'Communication not found on this lead');
  if (!(Date.now() - Date.parse(rec.at) <= REMARK_HOURS * 36e5))
    throw new HttpError(
      409,
      `Remarks can only be added within ${REMARK_HOURS} hours of the communication – this one was on ${new Date(rec.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    );
  const text = String(body.text ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (text.length < 3) throw new HttpError(400, 'Write the remarks (at least 3 characters)');
  if (text.length > 1000) throw new HttpError(400, 'Remarks can be at most 1000 characters');
  const prev = rec.remark?.text;
  rec.remark = { text, by: u.name, byId: u.id, at: nowIso(), ...(prev ? { edited: true } : {}) };
  await repo.put(type, rec);
  const what = type === 'call' ? `${rec.dir || ''} call`.trim() : `${rec.inbound ? 'Received ' : ''}${rec.ch}`;
  addEv(
    lead,
    'note',
    `Remarks on ${what} (${new Date(rec.at).toISOString().slice(0, 16).replace('T', ' ')} UTC): ${text.slice(0, 200)}`,
    u.name,
  );
  await repo.put('lead', lead);
  await addAudit(
    repo,
    prev ? 'Communication remarks changed' : 'Communication remarks added',
    rec.id,
    prev ? `"${prev.slice(0, 300)}" → "${text.slice(0, 300)}"` : text.slice(0, 500),
  );
  return c.json({ ok: true, kind: type, rec, lead });
});

/** Bulk lead import from an Excel / CSV sheet: dryRun checks every row, then the same rows are created. */
api.post('/leads/import', async (c) => {
  need(c, 'leads', 'C');
  const raw = await c.req.text();
  if (raw.length > 10_000_000) throw new HttpError(413, 'The file is too large');
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  const rows = Array.isArray(body?.rows) ? body.rows : null;
  if (!rows || !rows.length) throw new HttpError(400, 'The sheet has no rows to import');
  if (rows.length > IMPORT_MAX) throw new HttpError(413, `At most ${IMPORT_MAX} leads per file – split the sheet`);
  const r = await importLeads(c.get('repo'), c.get('user'), rows, {
    defaults: body.defaults && typeof body.defaults === 'object' ? body.defaults : {},
    sendMessages: body.sendMessages === true,
    allowDuplicates: body.allowDuplicates === true,
    dryRun: body.dryRun !== false,
  });
  if (r.queuedComms.length)
    await dispatch(
      c.env,
      wait(c),
      r.queuedComms.map((id) => ({ kind: 'send_comm' as const, id })),
    );
  return c.json({ results: r.results, summary: r.summary });
});

// Export and bulk update of existing leads – System Administrator only (the export holds parents' personal data and
// the upload changes leads in every branch). The Lead ID in each row is the lead's database key.
const onlySysAdmin = (c: any) => {
  if (c.get('user').role !== 'System Administrator')
    throw new HttpError(403, 'Only a System Administrator can export or bulk-update leads');
};
api.post('/leads/export', async (c) => {
  onlySysAdmin(c);
  const body = await c.req.json<{ ids?: unknown; comms?: unknown }>().catch(() => ({}) as any);
  const ids = Array.isArray(body.ids)
    ? ([...new Set(body.ids.map((x: unknown) => String(x)).filter(Boolean))] as string[])
    : [];
  if (!ids.length) throw new HttpError(400, 'No leads to export');
  if (ids.length > EXPORT_MAX) throw new HttpError(413, `At most ${EXPORT_MAX} leads per export – narrow the filters`);
  const withComms = body.comms === true;
  const comms: CommEntry[] = [];
  const rows = await exportLeads(c.get('repo'), ids, withComms ? { comms } : {});
  await addAudit(
    c.get('repo'),
    'Leads exported',
    'Export',
    `${rows.length} leads exported to Excel${withComms ? ` with the communication log (${comms.length} communications)` : ''}`,
    c.get('user').name,
  );
  return c.json(withComms ? { rows, comms } : { rows });
});
// Accounts view (read-only): course payments with their tax, cancelled transactions, refunds and Item Sell invoices
api.get('/accounts', async (c) => {
  need(c, 'accounts', 'V');
  const u = c.get('user'),
    branch = c.req.query('branch') || '';
  if (branch && !u.scope.includes(branch)) throw new HttpError(403, 'Outside your branch access');
  const r = await accountsData(c.get('repo'), u.scope, {
    from: c.req.query('from'),
    to: c.req.query('to'),
    branch: branch || undefined,
  });
  c.header('cache-control', 'no-store');
  return c.json(r);
});
// Accounts view: instalments to be collected, due up to a day (today … end of next month), overdue ones included
api.get('/accounts/dues', async (c) => {
  need(c, 'accounts', 'V');
  const u = c.get('user'),
    branch = c.req.query('branch') || '';
  if (branch && !u.scope.includes(branch)) throw new HttpError(403, 'Outside your branch access');
  const r = await accountsDues(c.get('repo'), u.scope, { branch: branch || undefined, to: c.req.query('to') });
  c.header('cache-control', 'no-store');
  return c.json(r);
});
api.post('/leads/bulk-update', async (c) => {
  onlySysAdmin(c);
  const raw = await c.req.text();
  if (raw.length > 10_000_000) throw new HttpError(413, 'The file is too large');
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  const rows = Array.isArray(body?.rows) ? body.rows : null;
  if (!rows || !rows.length) throw new HttpError(400, 'The sheet has no rows');
  if (rows.length > UPDATE_MAX) throw new HttpError(413, `At most ${UPDATE_MAX} leads per file – split the sheet`);
  const r = await bulkUpdateLeads(c.get('repo'), c.get('user'), rows, { dryRun: body.dryRun !== false });
  return c.json(r);
});

api.post('/leads', async (c) => {
  need(c, 'leads', 'C');
  const body = await c.req.json<any>();
  for (const k of ['student', 'parent', 'phone', 'branch', 'prog', 'src'])
    if (!String(body[k] ?? '').trim()) throw new HttpError(400, `${k} is required`);
  if (!/^\+?[\d\s()-]{7,20}$/.test(body.phone)) throw new HttpError(400, 'Enter a valid mobile number');
  if (body.email && !/^\S+@\S+\.\S+$/.test(body.email)) throw new HttpError(400, 'Enter a valid e-mail address');
  needScope(c, body.branch);
  const repo = c.get('repo');
  // Only documented fields reach the record; free text is length-capped
  const str = (v: unknown, n = 200) => (v == null ? undefined : String(v).slice(0, n));
  const cat = ['Hot', 'Warm', 'Cold'].includes(body.cat) ? body.cat : undefined;
  let cslr: string | undefined;
  if (body.cslr) {
    const st = await repo.get<any>('staff', String(body.cslr));
    if (
      !st ||
      st.role !== 'Counsellor' ||
      st.status !== 'Active' ||
      st.access === 'Disabled' ||
      !staffBranches(st).includes(String(body.branch))
    )
      throw new HttpError(422, 'Selected counsellor cannot take leads for this branch');
    cslr = st.id;
  }
  const input: any = {
    student: str(body.student, 120),
    parent: str(body.parent, 120),
    phone: str(body.phone, 20),
    email: str(body.email, 160),
    branch: String(body.branch),
    prog: String(body.prog),
    src: str(body.src, 60),
    camp: str(body.camp, 120),
    cat,
    age: Number.isFinite(+body.age) ? Math.max(0, Math.min(25, Math.floor(+body.age))) : 0,
    dob: /^\d{4}-\d{2}-\d{2}$/.test(body.dob || '') ? body.dob : '',
    school: str(body.school, 160),
    grade: str(body.grade, 40),
    curr: str(body.curr, 60),
    notes: str(body.notes, 2000),
    cslr,
    wa: body.wa !== false,
    em: body.em !== false,
    ph: body.ph !== false,
  };
  const dups = await findDup(repo, input.phone, input.email);
  if (dups.length && !body.allowDuplicate) {
    const sc = c.get('user').scope;
    return c.json(
      {
        error: 'Possible duplicate',
        duplicates: dups.map((d: any) =>
          sc.includes(d.branch) ? d : { kind: d.kind, id: d.id, branch: d.branch, name: 'Record in another branch' },
        ),
      },
      409,
    );
  }
  try {
    const r = await createLead(repo, input, c.get('user').name);
    await dispatch(
      c.env,
      wait(c),
      r.queuedComms.map((id) => ({ kind: 'send_comm' as const, id })),
    );
    return c.json({ lead: r.lead, assignedTo: r.route?.pick?.id ?? r.lead.cslr, duplicates: r.duplicates }, 201);
  } catch (e: any) {
    throw new HttpError(422, e.message);
  }
});

api.post('/leads/duplicates', async (c) => {
  need(c, 'leads', 'V');
  const { phone, email } = await c.req.json<any>();
  const sc = c.get('user').scope;
  const dups = (await findDup(c.get('repo'), phone, email)).map((d: any) =>
    sc.includes(d.branch) ? d : { kind: d.kind, id: d.id, branch: d.branch, name: 'Record in another branch' },
  );
  return c.json({ duplicates: dups });
});

/** Exotel click-to-call: rings the counsellor's mobile, then bridges to the parent. */
api.post('/leads/:id/click-to-call', async (c) => {
  need(c, 'leads', 'E');
  const repo = c.get('repo');
  const l = await repo.get<any>('lead', c.req.param('id'));
  if (!l) throw new HttpError(404, 'Lead not found');
  needScope(c, l.branch);
  const me = await repo.get<any>('staff', c.get('user').id);
  if (!me?.mobile) throw new HttpError(400, 'Add your mobile number to your staff profile first');
  const cfg = await repo.setting<any>('cfg');
  if (callBlocked(cfg, l))
    throw new HttpError(409, 'No phone-call consent recorded for this parent – calling is blocked.');
  const mode = modeFor(c.env, cfg, 'exotel');
  const cb = `${c.env.APP_BASE_URL.replace(/\/+$/, '')}/webhooks/exotel/status?token=${encodeURIComponent(c.env.EXOTEL_WEBHOOK_TOKEN || '')}&lead=${l.id}&staff=${me.id}`;
  try {
    const r = await clickToCall({ env: c.env, mode }, me.mobile, l.phone, cb, l.id);
    addEv(
      l,
      'call',
      `Click-to-call started via Exotel${mode === 'mock' ? ' (mock)' : ''} – ringing ${me.name} first`,
      me.name,
    );
    (l.pendingCalls ||= []).push({ sid: r.sid, at: nowIso(), by: me.id });
    await repo.put('lead', l);
    return c.json({ ok: true, mode, callSid: r.sid });
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** Incoming-call screen-pop polling (Exotel passthru writes call_events). */
api.get('/calls/incoming', async (c) => {
  const u = c.get('user');
  const since = c.req.query('since') || new Date(Date.now() - 60_000).toISOString();
  const r = await c.env.DB.prepare(
    `SELECT * FROM call_events WHERE at>? AND (staff_id=? OR (staff_id IS NULL AND branch IN (${inList(u.scope)}))) ORDER BY at DESC LIMIT 5`,
  )
    .bind(since, u.id, ...u.scope)
    .all();
  return c.json({ events: r.results || [], now: nowIso() });
});

// ------------------------------------------------------------------ opportunities, approvals, tasks
api.get('/opportunities', async (c) => {
  need(c, 'opportunities', 'V');
  const s = scopeWhere(c);
  const where = [s.sql];
  const binds: unknown[] = [...s.binds];
  if (c.req.query('stage')) {
    where.push('status=?');
    binds.push(c.req.query('stage'));
  }
  return c.json(await list(c, 'opp', where, binds, 'created_at DESC'));
});
api.get('/approvals', async (c) => {
  const u = c.get('user'),
    perms = c.get('perms');
  if (!['discount_requests', 'branch_transfers', 'reassignment'].some((r) => can(perms, u, r, 'V')))
    throw new HttpError(403, `${u.role} cannot view approvals`);
  const s = scopeWhere(c);
  const where = [s.sql];
  const binds: unknown[] = [...s.binds];
  if (c.req.query('status')) {
    where.push('status=?');
    binds.push(c.req.query('status'));
  }
  if (c.req.query('type')) {
    where.push("json_extract(data,'$.type')=?");
    binds.push(c.req.query('type'));
  }
  return c.json(await list(c, 'approval', where, binds));
});
api.get('/tasks', async (c) => {
  need(c, 'leads', 'V');
  const u = c.get('user');
  const s = scopeWhere(c);
  const where = [s.sql];
  const binds: unknown[] = [...s.binds];
  if (u.role === 'Counsellor') {
    where.push('owner=?');
    binds.push(u.id);
  }
  if (c.req.query('status')) {
    where.push('status=?');
    binds.push(c.req.query('status'));
  }
  if (c.req.query('overdue') === '1') {
    where.push("status='Pending' AND at<?");
    binds.push(nowIso());
  }
  return c.json(await list(c, 'task', where, binds, 'at ASC'));
});
/** Call dashboard: management or the branch head reminds the counsellor of a call that has not been made. */
const REMIND_ROLES = ['System Administrator', 'Management', 'Centre Administrator', 'Admissions Head'];
const REMIND_EVERY_MIN = 10;
api.post('/tasks/:id/remind', async (c) => {
  need(c, 'leads', 'V');
  const u = c.get('user'),
    repo = c.get('repo');
  if (!REMIND_ROLES.includes(u.role)) throw new HttpError(403, `${u.role} cannot send call reminders`);
  const t = await repo.get<any>('task', c.req.param('id'));
  const l = t && (await repo.get<any>('lead', t.lead));
  if (!l || (l.test && u.role !== 'System Administrator')) throw new HttpError(404, 'Follow-up not found');
  needScope(c, l.branch);
  if (t.status !== 'Pending') throw new HttpError(409, 'This call is no longer open');
  if (!t.cslr) throw new HttpError(409, 'Assign a counsellor first');
  if (t.reminded && Date.now() - Date.parse(t.reminded.at) < REMIND_EVERY_MIN * 6e4)
    throw new HttpError(409, `A reminder was sent less than ${REMIND_EVERY_MIN} minutes ago`);
  const staff = await repo.get<any>('staff', t.cslr);
  t.reminded = { at: nowIso(), by: u.id };
  await repo.put('task', t);
  addEv(l, 'sys', `Reminder sent to ${staff?.name || t.cslr} about the ${String(t.type).toLowerCase()}`, u.name);
  await repo.put('lead', l);
  await notify(repo, {
    type: 'fu',
    sev: 'warn',
    text: `${u.name} reminds you: ${t.type} with ${l.parent} for ${l.student} is waiting`,
    route: { page: 'lead', id: l.id },
    branch: l.branch,
    to: [t.cslr],
  });
  return c.json({ task: t, lead: l });
});

// ------------------------------------------------------------------ students, enrolments, payments
api.get('/students', async (c) => {
  need(c, 'students', 'V');
  const s = scopeWhere(c);
  const where = [s.sql];
  const binds: unknown[] = [...s.binds];
  if (c.req.query('q')) {
    where.push('(id LIKE ? OR data LIKE ?)');
    binds.push(`%${c.req.query('q')}%`, `%${c.req.query('q')}%`);
  }
  return c.json(await list(c, 'student', where, binds, 'id ASC'));
});
api.get('/students/:id', async (c) => {
  need(c, 'students', 'V');
  const repo = c.get('repo');
  const s = await repo.get<any>('student', c.req.param('id'));
  if (!s) throw new HttpError(404, 'Student not found');
  const enrollments = await repo.many<any>(
    'enrollment',
    "ref1=? AND json_extract(data,'$.sandboxSource') IS NULL",
    [s.id],
    'at',
  );
  if (!c.get('user').scope.includes(s.branch) && !enrollments.some((e) => c.get('user').scope.includes(e.branch)))
    throw new HttpError(403, 'Outside your branch access');
  const u = c.get('user'),
    perms = c.get('perms');
  const canEnr = can(perms, u, 'enrollments', 'V');
  const studentOrder =
    "ref2=? AND NOT EXISTS (SELECT 1 FROM docs checkout WHERE checkout.type='enrollment' AND checkout.id=docs.ref1 AND json_extract(checkout.data,'$.sandboxSource') IS NOT NULL)";
  const payments = can(perms, u, 'payments', 'V')
    ? (await repo.many<any>('payment', studentOrder, [s.id], 'at')).filter((p) => u.scope.includes(p.branch))
    : [];
  const syncs = canEnr ? await repo.many('moodle_sync', studentOrder, [s.id], 'at') : [];
  return c.json({
    student: s,
    enrollments: canEnr ? enrollments.filter((e) => u.scope.includes(e.branch)) : [],
    payments,
    moodle: syncs,
  });
});
api.get('/enrollments', async (c) => {
  need(c, 'enrollments', 'V');
  const s = scopeWhere(c);
  const where = [s.sql];
  const binds: unknown[] = [...s.binds];
  if (c.req.query('status')) {
    where.push('status=?');
    binds.push(c.req.query('status'));
  }
  return c.json(await list(c, 'enrollment', where, binds));
});
api.get('/payments', async (c) => {
  need(c, 'payments', 'V');
  const s = scopeWhere(c);
  const where = [s.sql];
  const binds: unknown[] = [...s.binds];
  if (c.req.query('from')) {
    where.push('at>=?');
    binds.push(c.req.query('from'));
  }
  if (c.req.query('to')) {
    where.push('at<=?');
    binds.push(c.req.query('to') + 'T23:59:59Z');
  }
  return c.json(await list(c, 'payment', where, binds));
});
async function billingDocFor(c: import('hono').Context<AppEnv>, p: any) {
  const repo = c.get('repo');
  const e = await repo.get<any>('enrollment', p.enr);
  if (p.test && e?.sandboxSource) {
    const source = await repo.get<any>('enrollment', e.sandboxSource);
    if (!source) throw new HttpError(404, 'Enrollment not found');
    needScope(c, source.branch);
    const payments = await sandboxPaymentRecords(c.env, c.get('user').scope, source.id);
    const receipt = payments.find((row) => row.id === p.id);
    if (!receipt) throw new HttpError(404, 'Payment not found');
    return loadBillingDoc(repo, p.id, { payment: receipt, enrollment: source, payments });
  }
  return loadBillingDoc(repo, p.id);
}

api.get('/payments/:id/receipt', async (c) => {
  needPayDocs(c, 'payments');
  const repo = c.get('repo');
  const p = await repo.get<any>('payment', c.req.param('id'));
  if (!p) throw new HttpError(404, 'Payment not found');
  needScope(c, p.branch);
  const d = await billingDocFor(c, p);
  if (!d) throw new HttpError(404, 'Payment not found');
  await addAudit(repo, 'Receipt generated', p.id, p.rc);
  c.header(
    'content-security-policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  c.header('cache-control', 'no-store');
  return c.html(receiptPage(d));
});
/**
 * Cancel a transaction (wrong course, miscommunication …). Payments are never deleted: the payment keeps its receipt
 * and invoice numbers, is marked Cancelled with who/when/parent's knowledge/reason, and drops out of every total.
 * A cancellation is final. Refunds of the money are handled separately.
 */
api.post('/payments/:id/cancel', async (c) => {
  const u = c.get('user');
  if (!(can(c.get('perms'), u, 'payments', 'C') || can(c.get('perms'), u, 'payments', 'E')))
    throw new HttpError(403, `${u.role} cannot cancel payments`);
  const repo = c.get('repo');
  const p = await repo.get<any>('payment', c.req.param('id'));
  if (!p) throw new HttpError(404, 'Payment not found');
  needScope(c, p.branch);
  if (p.test) throw new HttpError(409, 'Sandbox transactions cannot be cancelled here');
  if (p.status === 'Cancelled') throw new HttpError(409, 'This transaction is already cancelled');
  const body = await c.req
    .json<{ parentAware?: string; reason?: string; confirm?: boolean }>()
    .catch(() => ({}) as any);
  const parentAware = body.parentAware === 'Yes' || body.parentAware === 'No' ? body.parentAware : '';
  const reason = String(body.reason ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!parentAware)
    throw new HttpError(400, "Answer whether the transaction is being cancelled with the parent's knowledge");
  if (reason.length < 10) throw new HttpError(400, 'Describe the reason for the cancellation (at least 10 characters)');
  if (reason.length > 500) throw new HttpError(400, 'The reason can be at most 500 characters');
  if (body.confirm !== true) throw new HttpError(400, 'Confirm that the cancellation cannot be undone');
  const refunds = (await repo.many<any>('refund', 'ref1=?', [p.enr])).filter((r) => r.status !== 'Rejected');
  if (refunds.length)
    throw new HttpError(
      409,
      `The enrolment has a refund (${refunds.map((r) => r.id).join(', ')}) – settle the refund before cancelling a payment`,
    );
  p.status = 'Cancelled';
  p.cancel = { at: nowIso(), by: u.name, byId: u.id, parentAware, reason };
  await repo.put('payment', p);
  const e = await recalcEnrollment(repo, p.enr);
  const s = await repo.get<any>('student', p.stu);
  const who = s ? `${s.first} ${s.last}` : p.stu;
  await addAudit(
    repo,
    'Payment cancelled',
    p.id,
    `${p.rc} · ${money(p.amt, p.cur)} · ${who} · with parent's knowledge: ${parentAware} · ${reason}${p.erp?.name ? ' · cancel ERPNext entry ' + p.erp.name : ''}`,
  );
  await notify(repo, {
    type: 'pay',
    sev: 'warn',
    text: `Transaction cancelled: ${p.rc}, ${money(p.amt, p.cur)} – ${who}, by ${u.name}${parentAware === 'No' ? ' (parent not informed)' : ''}. Reason: ${reason}`.slice(
      0,
      300,
    ),
    route: { page: 'payRecords' },
    roles: ['Centre Administrator', 'Management', 'Reception'],
    branch: p.branch,
  });
  return c.json({ ok: true, payment: p, enrollment: e });
});

/** Invoice or receipt PDF for a payment (the same files the parent receives by e-mail). */
api.get('/payments/:id/:file{(?:invoice|receipt)\\.pdf}', async (c) => {
  needPayDocs(c, 'payments');
  const repo = c.get('repo');
  const p = await repo.get<any>('payment', c.req.param('id'));
  if (!p) throw new HttpError(404, 'Payment not found');
  needScope(c, p.branch);
  const d = await billingDocFor(c, p);
  if (!d) throw new HttpError(404, 'Payment not found');
  const kind: 'invoice' | 'receipt' = c.req.param('file').startsWith('invoice') ? 'invoice' : 'receipt';
  const bytes = kind === 'invoice' ? await invoicePdf(d) : await receiptPdf(d);
  await addAudit(
    repo,
    kind === 'invoice' ? 'Invoice PDF downloaded' : 'Receipt PDF downloaded',
    p.id,
    kind === 'invoice' ? d.invoiceNo : d.receiptNo,
  );
  return new Response(new Uint8Array(bytes), {
    headers: {
      'content-type': 'application/pdf',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': `attachment; filename="${docFileNames(d)[kind]}"`,
    },
  });
});

async function checkLiveCheckoutOrigin(c: Context<AppEnv>) {
  const origin = c.req.header('Origin');
  if (c.env.EASEBUZZ_ENV !== 'prod' || !origin || !URL.canParse(c.env.APP_BASE_URL)) return;
  const checkoutOrigin = new URL(c.env.APP_BASE_URL).origin;
  // OpenLiteSpeed can repeat Origin, which the runtime joins with commas.
  const requestOrigins = origin.split(',').map((value) => value.trim());
  const proxyOrigin = checkoutOrigin.replace(/^https:/, 'http:');
  const referer = c.req.header('Referer');
  const refererOrigin = referer && URL.canParse(referer) ? new URL(referer).origin : undefined;
  // The local Worker proxy can rewrite both Origin and Referer to HTTP.
  if (
    proxyOrigin !== checkoutOrigin &&
    c.req.header('Sec-Fetch-Site') === 'same-origin' &&
    (refererOrigin === checkoutOrigin ||
      (refererOrigin === proxyOrigin && c.req.header('X-Forwarded-Proto') === 'https')) &&
    requestOrigins.every((value) => value === checkoutOrigin || value === proxyOrigin)
  )
    return;
  if (!requestOrigins.every((value) => value === checkoutOrigin)) {
    const received = requestOrigins.map((value) =>
      /^(?:https?:\/\/[\w.:[\]-]+\/?|null)$/i.test(value) ? value : '[invalid origin]',
    );
    const diagnostic = { expected: checkoutOrigin, received };
    const error = 'Live checkout origin mismatch';
    console.warn(error, diagnostic);
    await writeLog(c.env, {
      integration: 'checkout',
      direction: 'in',
      operation: 'checkout.origin-mismatch',
      mode: 'live',
      method: c.req.method,
      status: 409,
      ok: false,
      error,
      request: JSON.stringify(diagnostic),
    });
    throw new HttpError(
      409,
      `Live checkout is configured for ${checkoutOrigin}. Open the CRM at its configured address, or use Easebuzz sandbox for local testing.`,
    );
  }
}

api.post('/payments/links', async (c) => {
  need(c, 'payments', 'C');
  await checkLiveCheckoutOrigin(c);
  const { enrollmentId, amount } = await c.req.json<{ enrollmentId: string; amount?: number }>();
  const repo = c.get('repo');
  const e = await repo.get<any>('enrollment', enrollmentId);
  if (!e) throw new HttpError(404, 'Enrollment not found');
  needScope(c, e.branch);
  try {
    if (e.test && c.get('user').role !== 'System Administrator') throw new HttpError(404, 'Enrollment not found');
    return c.json(
      await createPaymentLink(c.env, repo, enrollmentId, amount, c.get('user').name, { createdById: c.get('user').id }),
      201,
    );
  } catch (err: any) {
    if (err instanceof HttpError && err.status === 404) throw err;
    throw new HttpError(422, err.message);
  }
});
api.post('/payments/walk-in-link', async (c) => {
  need(c, 'enrollments', 'C');
  need(c, 'payments', 'C');
  await checkLiveCheckoutOrigin(c);
  const raw = await c.req.text();
  if (raw.length > 400_000) throw new HttpError(413, 'Too much data');
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  const { changes, amount } = body || {};
  if (amount != null && (typeof amount !== 'number' || !Number.isFinite(amount)))
    throw new HttpError(400, 'Invalid payment amount');
  try {
    return c.json(
      await createWalkInPaymentLink(c.env, c.get('repo'), c.get('user'), c.get('perms'), changes, amount),
      201,
    );
  } catch (err: any) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(422, err.message);
  }
});
api.get('/payments/links', async (c) => {
  need(c, 'payments', 'V');
  const enr = c.req.query('enrollmentId');
  const sc = c.get('user').scope;
  const r = await c.env.DB.prepare(
    `SELECT l.* FROM payment_links l JOIN docs e ON e.type='enrollment' AND e.id=l.enrollment_id WHERE e.branch IN (${inList(sc)}) ${enr ? 'AND l.enrollment_id=?' : ''} ORDER BY l.created_at DESC LIMIT 100`,
  )
    .bind(...sc, ...(enr ? [enr] : []))
    .all<any>();
  return c.json({
    items: (r.results || []).map((l) => ({
      ...l,
      draft: undefined,
      status: linkExpired(l) ? 'expired' : l.status,
      url: payLinkUrl(c.env, l.id),
    })),
  });
});

/** Payment link shared from an opportunity (Opportunity or Admission Decision stage). The body carries the filled-in
 *  enrolment form as sync changes; it is checked now and applied – the student is enrolled – when the parent pays. */
api.post('/opps/:id/payment-link', async (c) => {
  const u = c.get('user');
  if (!canShareOppLink(c.get('perms'), u)) throw new HttpError(403, `${u.role} cannot share payment links`);
  await checkLiveCheckoutOrigin(c);
  const repo = c.get('repo');
  const opp = await repo.get<any>('opp', c.req.param('id'));
  if (!opp) throw new HttpError(404, 'Opportunity not found');
  needScope(c, opp.branch);
  const raw = await c.req.text();
  if (raw.length > 400_000) throw new HttpError(413, 'Too much data');
  let body: { changes?: any[]; amount?: number };
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  const amount = body.amount === undefined || body.amount === null ? undefined : Number(body.amount);
  try {
    return c.json(await createOppPaymentLink(c.env, repo, u, c.get('perms'), opp.id, body.changes as any, amount), 201);
  } catch (err: any) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(422, err.message);
  }
});
api.get('/opps/:id/payment-links', async (c) => {
  need(c, 'opportunities', 'V');
  const repo = c.get('repo');
  const opp = await repo.get<any>('opp', c.req.param('id'));
  if (!opp) throw new HttpError(404, 'Opportunity not found');
  needScope(c, opp.branch);
  const r = await c.env.DB.prepare(
    'SELECT id,provider,enrollment_id,amount,currency,status,payment_id,created_by,created_at,paid_at,apply_error,expires_at,kind FROM payment_links WHERE opp_id=? ORDER BY created_at DESC LIMIT 20',
  )
    .bind(opp.id)
    .all<any>();
  return c.json({
    items: (r.results || []).map((l) => ({
      ...l,
      status: linkExpired(l) ? 'expired' : l.status,
      url: payLinkUrl(c.env, l.id),
    })),
  });
});

api.get('/payments/links/:id/status', async (c) => {
  const user = c.get('user');
  if (!can(c.get('perms'), user, 'payments', 'C')) need(c, 'payments', 'V');
  const link = await c.env.DB.prepare(
    "SELECT l.status, l.expires_at, l.payment_id, l.is_test, e.branch, original.branch AS source_branch, json_extract(e.data, '$.payStatus') AS pay_status FROM payment_links l JOIN docs e ON e.type='enrollment' AND e.id=l.enrollment_id LEFT JOIN docs original ON original.type='enrollment' AND original.is_test=0 AND original.id=json_extract(e.data, '$.sandboxSource') WHERE l.id=?",
  )
    .bind(c.req.param('id'))
    .first<{
      status: string;
      expires_at: string | null;
      payment_id: string | null;
      is_test: number;
      branch: string;
      source_branch: string | null;
      pay_status: string;
    }>();
  if (!link || (link.is_test && !link.source_branch && user.role !== 'System Administrator'))
    throw new HttpError(404, 'Link not found');
  needScope(c, link.branch);
  if (link.source_branch) needScope(c, link.source_branch);
  return c.json({
    status: link.status === 'paid' && !link.payment_id ? 'confirming' : linkExpired(link) ? 'expired' : link.status,
    paymentStatus: link.pay_status,
  });
});

/** Preview and send a Gupshup payment template to the parent saved on the order. */
api.on(['GET', 'POST'], '/payments/links/:id/whatsapp', async (c) => {
  const { env } = c;
  const user = c.get('user');
  const repo = c.get('repo');
  const link = await env.DB.prepare('SELECT * FROM payment_links WHERE id=?').bind(c.req.param('id')).first<any>();
  if (!link) throw new HttpError(404, 'Link not found');
  const enrollment = await repo.get<any>('enrollment', link.enrollment_id);
  const sandbox = !!link.is_test || link.provider === 'easebuzz-test';
  if (
    sandbox &&
    (!sandboxPaymentViewEnabled(env) ||
      !enrollment?.test ||
      (!enrollment.sandboxSource && user.role !== 'System Administrator'))
  ) {
    throw new HttpError(404, 'Link not found');
  }
  const order = enrollment?.sandboxSource ? await repo.get<any>('enrollment', enrollment.sandboxSource) : enrollment;
  const oppId = link.opp_id || order?.opp;
  const opp = oppId ? await repo.get<any>('opp', oppId) : null;
  const walkIn = !enrollment ? walkInLinkDraft(link) : null;
  if (enrollment && order) {
    need(c, 'payments', 'C');
    needScope(c, enrollment.branch);
    needScope(c, order.branch);
  } else if (!enrollment && opp) {
    if (!canShareOppLink(c.get('perms'), user)) throw new HttpError(403, 'Your role cannot share payment links');
    needScope(c, opp.branch);
  } else if (walkIn) {
    need(c, 'payments', 'C');
    needScope(c, walkIn.enrollment.branch);
  } else {
    throw new HttpError(404, 'Payment order not found');
  }
  if (linkExpired(link)) throw new HttpError(409, 'This link has expired – create a new one');
  if (link.status !== 'created') throw new HttpError(409, `This link is ${link.status}`);

  const lead = opp?.lead ? await repo.get<any>('lead', opp.lead) : null;
  const draft = !enrollment && link.draft ? JSON.parse(link.draft) : [];
  const studentId =
    order?.stu || draft.find((change: any) => change.coll === 'enr' && change.id === link.enrollment_id)?.doc.stu;
  const student =
    draft.find((change: any) => change.coll === 'students' && change.id === studentId)?.doc ||
    (studentId ? await repo.get<any>('student', studentId) : null);
  const parent = student?.parents?.[0];
  const destination = waNumber(parent?.mobile || lead?.phone || '');
  if (!/^[1-9]\d{6,14}$/.test(destination)) {
    throw new HttpError(422, 'Save a parent mobile number with its country code before sending.');
  }
  const config = await repo.setting<any>('cfg');
  if (lead && config.consentReq?.wa && !lead.wa)
    throw new HttpError(409, 'Record WhatsApp consent for the parent before sending.');
  const templates = gupshupPaymentTemplates(env, sandbox);
  if (c.req.method === 'GET') return c.json({ mobile: '+' + destination, templates });

  const { mobile, templateId } = await c.req.json<{ mobile?: string; templateId?: string }>();
  if (mobile !== '+' + destination)
    throw new HttpError(409, 'The saved parent mobile changed. Reopen the link to review the new number.');
  if (!templates.length) throw new HttpError(503, 'Configure an approved Gupshup payment template before sending.');
  const selected =
    templateId === undefined && templates.length === 1 ? templates[0] : templates.find(({ id }) => id === templateId);
  if (!selected) {
    throw new HttpError(400, 'Select a configured Gupshup payment template.');
  }
  if (env.INTEGRATION_MODE === 'mock' || !config.integ?.wa?.on) {
    throw new HttpError(409, 'Enable WhatsApp and use INTEGRATION_MODE=auto to send through Gupshup.');
  }
  let messageId: string;
  if (selected.testOnly) {
    if (!env.GUPSHUP_CLIENT_ID?.trim() || !env.GUPSHUP_API_TOKEN?.trim()) {
      throw new HttpError(503, 'Configure the Gupshup Enterprise client ID and API token for the sandbox test.');
    }
    try {
      const ref = link.id + '-' + crypto.randomUUID().slice(0, 8);
      const result = await sendGupshupTemplate({ env, mode: 'live', isTest: true }, destination, selected.id, ref, {
        interactive: false,
      });
      messageId = result.id;
    } catch (error) {
      throw new HttpError(502, error instanceof Error ? error.message : 'Gupshup did not confirm the test message.');
    }
  } else {
    const url = sandbox ? link.url : payLinkUrl(env, link.id);
    if (!url?.startsWith('https://'))
      throw new HttpError(409, 'The payment link needs a public HTTPS URL before it can be sent.');
    messageId = await sendGupshupPaymentLink(env, destination, url, selected.id, link.id, sandbox);
  }
  try {
    await markLinkSent(env, link.id, {
      by: user.name,
      byId: user.id,
      via: 'WhatsApp',
      to: '+' + destination,
      recipient: parent?.name || lead?.parent,
      status: selected.testOnly ? 'Test message accepted by Gupshup' : 'Accepted by Gupshup',
    });
    return c.json({ ok: true, messageId });
  } catch {
    return c.json({ ok: true, messageId, historySaved: false });
  }
});

/** Send a payment link to the parent over WhatsApp or e-mail (respects consent). */
api.post('/payments/links/:id/send', async (c) => {
  const { channel } = await c.req.json<{ channel: 'WhatsApp' | 'Email' }>();
  const link = await c.env.DB.prepare('SELECT * FROM payment_links WHERE id=?').bind(c.req.param('id')).first<any>();
  if (!link) throw new HttpError(404, 'Link not found');
  const repo = c.get('repo');
  if (link.is_test || link.provider === 'easebuzz-test') {
    // Sandbox (Easebuzz test checkout) links: on development/UAT copies they can be e-mailed to confirm the flow;
    // never on production, and never by WhatsApp.
    if (c.env.APP_ENV === 'production' || channel !== 'Email')
      throw new HttpError(409, 'Sandbox payment links are for internal testing.');
    if (linkExpired(link)) throw new HttpError(409, 'This link has expired – create a new one');
    if (link.status !== 'created') throw new HttpError(409, `This link is ${link.status}`);
    need(c, 'payments', 'C');
    const te = await repo.get<any>('enrollment', link.enrollment_id);
    const src = te?.sandboxSource ? await repo.get<any>('enrollment', te.sandboxSource) : te;
    if (!src) throw new HttpError(404, 'Enrollment not found');
    needScope(c, src.branch);
    const ts = await repo.get<any>('student', src.stu);
    if (!ts) throw new HttpError(404, 'Student not found');
    const tp = (ts.parents || [])[0] || {};
    const text = `Dear ${tp.name || 'Parent'}, please use this secure link to pay ${money(link.amount, link.currency)} for ${ts.first}'s enrolment at Lab of Future: ${link.url}${link.expires_at ? ' – the link is valid for 24 hours.' : ''} (TEST payment – Easebuzz sandbox, no real money is charged.)`;
    const r = await sendToParent(c.env, repo, ts, 'Email', text);
    if (!r.ok) throw new HttpError(502, r.status.replace(/^Failed – /, ''));
    await markLinkSent(c.env, link.id, { by: c.get('user').name, byId: c.get('user').id, via: 'Email', to: tp.email });
    return c.json({ ok: true, status: r.status });
  }
  if (linkExpired(link)) throw new HttpError(409, 'This link has expired – create a new one');
  if (link.status !== 'created') throw new HttpError(409, `This link is ${link.status}`);
  const linkUrl = payLinkUrl(c.env, link.id);
  if (!['WhatsApp', 'Email'].includes(channel)) throw new HttpError(400, 'Choose WhatsApp or Email');
  const e = await repo.get<any>('enrollment', link.enrollment_id);
  if (!e && link.opp_id) {
    // Shared from an opportunity: the student is not enrolled yet – the message goes to the lead's parent
    if (!canShareOppLink(c.get('perms'), c.get('user')))
      throw new HttpError(403, `${c.get('user').role} cannot share payment links`);
    const opp = await repo.get<any>('opp', link.opp_id);
    if (!opp) throw new HttpError(404, 'Opportunity not found');
    needScope(c, opp.branch);
    const lead = await repo.get<any>('lead', opp.lead);
    if (!lead) throw new HttpError(404, 'Lead not found');
    const progs = await repo.many<any>('program');
    const prog = (progs.find((p) => p.id === opp.prog) || { name: opp.prog }).name;
    const text = `Dear ${lead.parent || 'Parent'}, please use this secure link to pay ${money(link.amount, link.currency)} for ${opp.student}'s enrolment in ${prog} at Lab of Future: ${linkUrl} – the seat is confirmed as soon as the payment is received. The link is valid for 24 hours.`;
    const id = await repo.newId('cm');
    await repo.put('comm', {
      id,
      lead: lead.id,
      ch: channel,
      tpl: 'Payment link',
      text,
      at: nowIso(),
      status: 'Queued',
      by: c.get('user').name,
    });
    await markLinkSent(c.env, link.id, {
      by: c.get('user').name,
      byId: c.get('user').id,
      via: channel,
      to: channel === 'WhatsApp' ? lead.phone : lead.email,
      recipient: lead.parent,
      commId: id,
      status: 'Queued',
    });
    await dispatch(c.env, wait(c), [{ kind: 'send_comm', id }]);
    await markLinkSent(c.env, link.id, {
      by: c.get('user').name,
      byId: c.get('user').id,
      via: channel,
      to: channel === 'WhatsApp' ? lead.phone : lead.email,
    });
    return c.json({ ok: true, commId: id });
  }
  need(c, 'payments', 'C');
  const walkIn = !e ? walkInLinkDraft(link) : null;
  const order = e || walkIn?.enrollment;
  if (!order) throw new HttpError(404, 'Enrollment not found');
  needScope(c, order.branch);
  const s = walkIn?.student || (await repo.get<any>('student', order.stu));
  if (!s) throw new HttpError(404, 'Student not found');
  const opp = order.opp ? await repo.get<any>('opp', order.opp) : null;
  const lead = opp ? await repo.get<any>('lead', opp.lead) : null;
  const parent = (s?.parents || [])[0] || {};
  const text = `Dear ${lead?.parent || parent.name || 'Parent'}, please use this secure link to pay ${money(link.amount, link.currency)} for ${s.first}'s enrolment at Lab of Future: ${linkUrl}${link.expires_at ? ' – the link is valid for 24 hours.' : ''}`;
  if (lead) {
    const id = await repo.newId('cm');
    await repo.put('comm', {
      id,
      lead: lead.id,
      ch: channel,
      tpl: 'Payment link',
      text,
      at: nowIso(),
      status: 'Queued',
      by: c.get('user').name,
    });
    await markLinkSent(c.env, link.id, {
      by: c.get('user').name,
      byId: c.get('user').id,
      via: channel,
      to: channel === 'WhatsApp' ? lead.phone : lead.email,
      recipient: lead.parent,
      commId: id,
      status: 'Queued',
    });
    await dispatch(c.env, wait(c), [{ kind: 'send_comm', id }]);
    await markLinkSent(c.env, link.id, {
      by: c.get('user').name,
      byId: c.get('user').id,
      via: channel,
      to: channel === 'WhatsApp' ? lead.phone : lead.email,
    });
    return c.json({ ok: true, commId: id });
  }
  // Pending walk-ins record the message in link history without writing the student before payment.
  const r = await sendToParent(c.env, repo, s, channel, text, { recordOnStudent: !walkIn });
  if (r.ok)
    await markLinkSent(c.env, link.id, {
      by: c.get('user').name,
      byId: c.get('user').id,
      via: channel,

      to: channel === 'WhatsApp' ? parent.mobile : parent.email,
      recipient: parent.name,
      status: r.status,
    });
  return c.json({ ok: r.ok, status: r.status }, r.ok ? 200 : 502);
});

/**
 * Payments → Payment links: every link with who it went to, who created and sent it, and whether the parent paid.
 * Counsellors (and anyone without payment access) see only the links they created or sent.
 */
api.get('/payments/link-list', async (c) => {
  const u = c.get('user'),
    perms = c.get('perms');
  const canPay = can(perms, u, 'payments', 'V');
  if (!canPay && !canShareOppLink(perms, u)) throw new HttpError(403, `${u.role} cannot view payment links`);
  const own = u.role === 'Counsellor' || !canPay;
  const repo = c.get('repo');
  const db = c.env.DB;
  const q = c.req.query();
  const { limit, offset: requestedOffset } = page(c);
  const offset = Math.min(requestedOffset, Number.MAX_SAFE_INTEGER);
  const sandboxHistory = sandboxPaymentViewEnabled(c.env) && (canPay || can(perms, u, 'payments', 'C'));
  const scope = inList(u.scope);
  const linkBranch = "COALESCE(NULLIF(e.branch,''), o.branch, json_extract(draft_order.value,'$.doc.branch'))";
  const studentData = "COALESCE(s.data, json_extract(draft_student.value,'$.doc'))";
  const scoped = `WITH links AS (
    SELECT l.*, CASE WHEN l.status='created' AND l.expires_at!='' AND l.expires_at<? THEN 'expired' ELSE l.status END AS effective_status,
      ${linkBranch} AS branch, e.id AS enrollment, o.id AS opp, lead.id AS lead, s.id AS student_id,
      COALESCE(NULLIF(TRIM(COALESCE(json_extract(${studentData},'$.first'),'') || ' ' || COALESCE(json_extract(${studentData},'$.last'),'')),''),
        json_extract(o.data,'$.student'),'') AS student,
      COALESCE(NULLIF(json_extract(lead.data,'$.parent'),''), NULLIF(json_extract(${studentData},'$.parents[0].name'),''),
        json_extract(o.data,'$.parent'),'') AS parent,
      COALESCE(NULLIF(json_extract(lead.data,'$.phone'),''), json_extract(${studentData},'$.parents[0].mobile'),'') AS phone,
      COALESCE(NULLIF(json_extract(lead.data,'$.email'),''), json_extract(${studentData},'$.parents[0].email'),'') AS email,
      COALESCE(NULLIF(json_extract(e.data,'$.prog'),''), json_extract(o.data,'$.prog'), json_extract(draft_order.value,'$.doc.prog'),'') AS programme_id,
      json_extract(p.data,'$.rc') AS receipt, p.status AS payment_status
    FROM payment_links l
    LEFT JOIN docs e ON e.type='enrollment' AND e.id=l.enrollment_id
    ${
      sandboxHistory
        ? `LEFT JOIN docs original ON original.type='enrollment' AND original.is_test=0
      AND original.id=json_extract(e.data,'$.sandboxSource')`
        : ''
    }
    LEFT JOIN docs o ON o.type='opp' AND o.id=COALESCE(NULLIF(l.opp_id,''), e.ref2)
    LEFT JOIN json_each(CASE WHEN l.kind='walk-in' AND e.id IS NULL THEN l.draft END) draft_order
      ON json_extract(draft_order.value,'$.coll')='enr' AND json_extract(draft_order.value,'$.id')=l.enrollment_id
    LEFT JOIN docs s ON s.type='student' AND s.id=COALESCE(e.ref1, json_extract(draft_order.value,'$.doc.stu'))
    LEFT JOIN json_each(CASE WHEN draft_order.value IS NOT NULL AND s.id IS NULL THEN l.draft END) draft_student
      ON json_extract(draft_student.value,'$.coll')='students' AND json_extract(draft_student.value,'$.id')=json_extract(draft_order.value,'$.doc.stu')
    LEFT JOIN docs lead ON lead.type='lead' AND lead.id=o.ref1
    LEFT JOIN docs p ON p.type='payment' AND p.id=l.payment_id
    WHERE ${linkBranch} IN (${scope})
    AND (l.is_test=0 ${
      sandboxHistory
        ? `OR (l.is_test=1 AND l.provider='easebuzz-test' AND e.is_test=1 AND
      (original.branch IN (${scope}) OR (original.id IS NULL AND ?)))`
        : ''
    })
    ${
      own
        ? `AND (l.created_by_id=? OR l.sent_by_id=? OR (l.created_by_id IS NULL AND l.created_by=?)
      OR EXISTS (SELECT 1 FROM payment_link_sends h WHERE h.link_id=l.id AND h.sent_by_id=?))`
        : ''
    }
  )`;
  const binds = [
    nowIso(),
    ...u.scope,
    ...(sandboxHistory ? [...u.scope, u.role === 'System Administrator' ? 1 : 0] : []),
    ...(own ? [u.id, u.id, u.name, u.id] : []),
  ];
  const search = (q.q || '').trim().toLowerCase().slice(0, 200);
  const filter = [
    q.status === 'paid'
      ? "effective_status='paid'"
      : q.status === 'open'
        ? "effective_status='created'"
        : q.status === 'unpaid'
          ? "effective_status NOT IN ('created','paid')"
          : '1',
  ];
  if (search) {
    const searchable = [
      'id',
      'student',
      'student_id',
      'parent',
      'phone',
      'email',
      'created_by',
      'sent_by',
      'sent_to',
      'opp',
      'enrollment',
      'receipt',
    ];
    const text = searchable.map((field) => `COALESCE(${field},'')`).join(' || char(10) || ');
    filter.push(`(INSTR(LOWER(${text}), ?)>0 OR EXISTS (
      SELECT 1 FROM payment_link_sends h LEFT JOIN docs c ON c.type='comm' AND c.id=h.comm_id
      WHERE h.link_id=links.id AND INSTR(LOWER(COALESCE(h.recipient,'') || char(10) ||
        COALESCE(json_extract(c.data,'$.paymentLinkTo'), h.sent_to,'') || char(10) || COALESCE(h.sent_by,'')), ?)>0))`);
  }
  const days = dateRange('created_at', q);
  filter.push(...days.sql);
  const where = filter.join(' AND ');
  const filterBinds = [...(search ? [search, search] : []), ...days.binds];
  const sortDirection = q.direction === 'asc' ? 'ASC' : 'DESC';
  const byAmount = q.sort === 'amount';
  const fx = byAmount ? JSON.stringify((await repo.setting('fx')) || {}) : null;
  const order = byAmount
    ? `amount * COALESCE(NULLIF((SELECT value FROM json_each(?) WHERE key=currency),0),1) ${sortDirection}, created_at DESC, id DESC`
    : `created_at ${sortDirection}, id ${sortDirection}`;

  const [summaryRows, pageRows] = await db.batch([
    db
      .prepare(
        `${scoped}
      SELECT currency, COUNT(*) AS links, SUM(CASE WHEN ${where} THEN 1 ELSE 0 END) AS matches,
        SUM(effective_status='created') AS open, SUM(effective_status NOT IN ('paid','created')) AS unpaid,
        SUM(effective_status='paid' AND payment_status IS NOT 'Cancelled') AS paid,
        SUM(CASE WHEN effective_status='paid' AND payment_status IS NOT 'Cancelled' THEN amount ELSE 0 END) AS collected
      FROM links GROUP BY currency`,
      )
      .bind(...binds, ...filterBinds),
    db
      .prepare(
        `${scoped},
      page AS (SELECT * FROM links WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?)
      SELECT page.*, COALESCE(json_extract(program.data,'$.name'), programme_id) AS prog,
        (SELECT json_group_array(json_object('by', sent_by, 'via', sent_via, 'to', sent_to,
          'recipient', recipient, 'at', sent_at, 'status', status))
        FROM (SELECT h.sent_by, h.sent_via, COALESCE(json_extract(c.data,'$.paymentLinkTo'), h.sent_to) AS sent_to,
          h.recipient, h.sent_at, COALESCE(c.status, h.status) AS status
          FROM payment_link_sends h LEFT JOIN docs c ON c.type='comm' AND c.id=h.comm_id
          WHERE h.link_id=page.id ORDER BY h.sent_at DESC, h.id DESC)) AS send_history
      FROM page LEFT JOIN docs program ON program.type='program' AND program.id=page.programme_id
      ORDER BY ${order}`,
      )
      .bind(...binds, ...filterBinds, ...(fx === null ? [] : [fx]), limit, offset, ...(fx === null ? [] : [fx])),
  ]);
  const totals = {
    links: 0,
    matches: 0,
    open: 0,
    unpaid: 0,
    paid: 0,
    collected: [] as { currency: string; amount: number }[],
  };
  for (const row of summaryRows.results as any[]) {
    totals.links += row.links;
    totals.matches += row.matches;
    totals.open += row.open;
    totals.unpaid += row.unpaid;
    totals.paid += row.paid;
    totals.collected.push({ currency: row.currency, amount: row.collected });
  }
  const items = (pageRows.results as any[]).map((l) => ({
    id: l.id,
    url: payLinkUrl(c.env, l.id),
    provider: l.provider,
    kind: l.kind || (l.opp_id ? 'opp' : 'collect'),
    amount: l.amount,
    currency: l.currency,
    status: l.effective_status,
    sandbox: !!l.is_test || l.provider === 'easebuzz-test',
    applyError: l.apply_error || null,
    student: l.student,
    studentId: l.student_id,
    parent: l.parent,
    phone: l.phone,
    email: l.email,
    branch: l.branch,
    prog: l.prog,
    enrollment: l.enrollment,
    opp: l.opp,
    lead: l.lead,
    createdBy: l.created_by,
    createdAt: l.created_at,
    expiresAt: l.expires_at,
    sentBy: l.sent_by,
    sentVia: l.sent_via,
    sentTo: l.sent_to,
    sentAt: l.sent_at,
    sends: l.sends || 0,
    sendHistory: JSON.parse(l.send_history),
    paidAt: l.paid_at,
    receipt: l.receipt || null,
    paymentStatus: l.payment_status || null,
  }));
  return c.json({ items, own, total: totals.matches, limit, offset, totals });
});

// ------------------------------------------------------------------ LMS calls (enrol / cancel); /moodle/syncs kept as an alias
const syncList = async (c: any) => {
  need(c, 'enrollments', 'V');
  const s = scopeWhere(c);
  const where = [s.sql];
  const binds: unknown[] = [...s.binds];
  if (c.req.query('status')) {
    where.push('status=?');
    binds.push(c.req.query('status'));
  }
  if (c.req.query('op')) {
    where.push("json_extract(data,'$.op')=?");
    binds.push(c.req.query('op'));
  }
  return c.json(await list(c, 'moodle_sync', where, binds));
};
const syncGet = async (c: any) => {
  need(c, 'enrollments', 'V');
  const m = await c.get('repo').get('moodle_sync', c.req.param('id'));
  if (!m) throw new HttpError(404, 'LMS call not found');
  needScope(c, (await c.get('repo').getRow('moodle_sync', m.id))?.branch);
  return c.json(m);
};
const syncRetry = async (c: any) => {
  const u = c.get('user');
  if (!['System Administrator', 'Admissions Head', 'Centre Administrator', 'Management'].includes(u.role))
    throw new HttpError(403, `${u.role} cannot retry LMS calls`);
  const repo = c.get('repo');
  const m = await repo.get('moodle_sync', c.req.param('id'));
  if (!m) throw new HttpError(404, 'LMS call not found');
  needScope(c, (await repo.getRow('moodle_sync', m.id))?.branch);
  if (!['Failed', 'Retry Required', 'Awaiting Setup'].includes(m.status))
    throw new HttpError(
      409,
      m.status === 'Warnings'
        ? 'LMS received this order with warnings. Resolve it with LOF; do not re-send or edit the accepted order.'
        : 'Only failed calls or calls awaiting setup can be retried',
    );
  const claim = await c.env.DB.prepare(
    "UPDATE docs SET status='Pending', data=json_insert(json_set(data,'$.status','Pending'),'$.hist[#]',json(?)) WHERE type='moodle_sync' AND id=? AND status IN ('Failed','Retry Required','Awaiting Setup')",
  )
    .bind(JSON.stringify({ at: nowIso(), s: 'Pending', msg: `Manual retry by ${u.name}` }), m.id)
    .run();
  if (!claim.meta.changes) throw new HttpError(409, 'The call changed or another retry is already running');
  return c.json(await processSync(c.env, repo, m.id));
};
for (const base of ['/lms/calls', '/moodle/syncs']) {
  api.get(base, syncList);
  api.get(base + '/:id', syncGet);
  api.post(base + '/:id/retry', syncRetry);
}

/** What the enrol call would send for an enrolment, and which required fields are still missing. */
api.get('/lms/preview/:enrollmentId', async (c) => {
  need(c, 'enrollments', 'V');
  const repo = c.get('repo');
  const e = await repo.get<any>('enrollment', c.req.param('enrollmentId'));
  if (!e) throw new HttpError(404, 'Enrolment not found');
  needScope(c, e.branch);
  const [s, program, cfg, fee] = await Promise.all([
    repo.get('student', e.stu),
    repo.get('program', e.prog),
    repo.setting('cfg'),
    e.feeId ? repo.get<{ courseId?: string }>('fee', e.feeId) : null,
  ]);
  const calls = await repo.many<any>('moodle_sync', 'ref1=?', [e.id]);
  const call = calls.find((m) => m.op !== 'cancel' && m.payload);
  const attempted = call && (call.requestUrl || call.response);
  const identity = e.sandboxSource ? sandboxIdentity(e) : s;
  const payload = call
    ? attempted
      ? call.payload
      : { ...call.payload, ...lmsParentDetails(identity) }
    : lmsEnrolPayload(e, identity, program, cfg.lms, { programmeCode: program?.code, courseId: fee?.courseId });
  const missing = lmsMissing(payload);
  if (!attempted && payload.parent_email && !payload.parent_id) missing.push('verified parent ID');
  return c.json({
    enrol: { wsfunction: 'local_lofplatform_erp_purchase', ...payload },
    cancel: { wsfunction: 'local_lofplatform_erp_cancel', reference: e.id },
    missing,
    mode: modeFor(c.env, cfg, 'lms'),
  });
});

// Run the same pre-payment checks before the wizard opens its payment step.
api.post('/lms/enrolment-check', async (c) => {
  const { branch, prog, pkg, studentId, student, opportunityId } = await c.req.json();
  if (![branch, prog, pkg].every((value) => typeof value === 'string' && value.trim()))
    throw new HttpError(400, 'Select a branch, programme and package.');
  needScope(c, branch);
  const repo = c.get('repo');
  if (typeof opportunityId === 'string' && opportunityId) {
    if (!canShareOppLink(c.get('perms'), c.get('user')))
      throw new HttpError(403, 'You cannot share opportunity payment links');
    const opp = await repo.get<any>('opp', opportunityId);
    if (!opp) throw new HttpError(404, 'Opportunity not found');
    needScope(c, opp.branch);
  } else {
    need(c, 'enrollments', 'C');
  }
  const date = dayKey(new Date());
  const fee = feeFor(await repo.many('fee', 'branch=?', [branch]), prog, branch, pkg, date);
  if (!fee) throw new HttpError(409, 'No active fee record for this programme, branch and package.');
  let profile;
  if (studentId) {
    profile = await repo.get('student', studentId);
    const { scope } = c.get('user');
    if (
      !profile ||
      (!scope.includes(profile.branch) &&
        !(await repo.count('enrollment', `ref1=? AND branch IN (${inList(scope)})`, [studentId, ...scope])))
    )
      throw new HttpError(404, 'Select an available student before continuing.');
  } else {
    profile = { ...student, id: 'preview' };
    const email = studentEmailKey(profile.email);
    if (email && (await repo.count('student', "lower(trim(json_extract(data,'$.email')))=?", [email])))
      throw new HttpError(
        409,
        'This student email already belongs to a CRM profile. Go back and select Existing student.',
      );
  }
  const cfg = await repo.setting('cfg');
  try {
    await prepareLmsOrder(
      c.env,
      repo,
      cfg,
      { id: 'preview', branch, prog, pkg, date, lmsValidUntil: fee.validUntil },
      profile,
      await repo.get('program', prog),
    );
  } catch (error) {
    if (!(error instanceof LmsError)) throw error;
    throw new HttpError(
      error.retryable ? 503 : 409,
      error.message,
      error.code === 'duplicatecredit' ? { code: error.code } : undefined,
    );
  }
  return c.json({ ok: true });
});

// Read-only Moodle operations. Tokens stay on the server; student lookups require branch access.
api.post('/lms/catalogue', async (c) => {
  need(c, 'configuration', 'V');
  const cfg = await c.get('repo').setting<any>('cfg');
  const body = await c.req.json<any>();
  if (body.track !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(body.track))
    throw new HttpError(400, 'Invalid Track code');
  const mode = modeFor(c.env, cfg, 'lms');
  return c.json({ mode, data: await catalogue({ env: c.env, mode }, body.track) });
});
api.post('/lms/students/:id/lookup', async (c) => {
  need(c, 'students', 'V');
  const repo = c.get('repo');
  const s = await repo.get<any>('student', c.req.param('id'));
  if (!s) throw new HttpError(404, 'Student not found');
  needScope(c, s.branch);
  const cfg = await repo.setting<any>('cfg');
  const mode = modeFor(c.env, cfg, 'lms', !!s.test);
  return c.json({ mode, data: await studentLookup({ env: c.env, mode, isTest: !!s.test }, s.id) });
});

// ------------------------------------------------------------------ instalments, refunds, targets
api.get('/enrollments/:id/instalments', async (c) => {
  need(c, 'payments', 'V');
  const repo = c.get('repo');
  const e = await repo.get<any>('enrollment', c.req.param('id'));
  if (!e) throw new HttpError(404, 'Enrolment not found');
  needScope(c, e.branch);
  const cfg = await repo.setting<any>('cfg');
  const term = (cfg.payTerms || []).find((t: any) => t.id === e.term) || null;
  return c.json({
    enrollment: e.id,
    term: term ? { id: term.id, name: term.name, grace: term.grace } : null,
    currency: e.cur,
    total: e.total,
    paid: e.paid,
    instalments: instStatus(e, term, dayKey(new Date())),
  });
});
api.get('/refunds/suggest', async (c) => {
  const u = c.get('user'),
    perms = c.get('perms');
  if (!(can(perms, u, 'enrollments', 'E') || can(perms, u, 'payments', 'C')))
    throw new HttpError(403, `${u.role} cannot request refunds`);
  const repo = c.get('repo');
  const e = await repo.get<any>('enrollment', c.req.query('enrollmentId') || '');
  if (!e) throw new HttpError(404, 'Enrolment not found');
  needScope(c, e.branch);
  const sessions = Math.floor(+(c.req.query('sessions') || 0));
  if (!(sessions >= 0)) throw new HttpError(400, 'sessions must be 0 or more');
  const cfg = await repo.setting<any>('cfg');
  const days = daysBetween(e.date, dayKey(new Date()));
  const r = refundCalc(e, days, sessions, cfg.refund || { rules: [] });
  return c.json({
    enrollment: e.id,
    currency: e.cur,
    days,
    sessions,
    ...r,
    approver: cfg.refund?.approver,
    confirmed: !!cfg.refund?.confirmed,
  });
});
api.get('/targets', async (c) => {
  const u = c.get('user'),
    perms = c.get('perms');
  const month = c.req.query('month') || dayKey(new Date()).slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, 'month must be YYYY-MM');
  const repo = c.get('repo');
  const cfg = await repo.setting<any>('cfg');
  const staff = (await repo.many<any>('staff')).filter(
    (s) =>
      s.role === 'Counsellor' &&
      staffBranches(s).some((b) => u.scope.includes(b)) &&
      (u.role !== 'Counsellor' || s.id === u.id),
  );
  if (u.role !== 'Counsellor' && !can(perms, u, 'reports', 'V'))
    throw new HttpError(403, `${u.role} cannot view targets`);
  const enr = (await repo.many<any>('enrollment', `branch IN (${inList(u.scope)})`, u.scope)).filter(
    (e) => e.date?.startsWith(month) && e.status !== 'Withdrawn',
  );
  const leads = await repo.many<any>('lead', `branch IN (${inList(u.scope)})`, u.scope);
  const rows = staff.map((s) => {
    const t = (cfg.targets || []).find((x: any) => x.m === month && x.c === s.id) || null;
    const mine = enr.filter((e) => e.cslr === s.id);
    const ls = leads.filter((l) => l.cslr === s.id && dayKey(new Date(l.enq)).startsWith(month));
    return {
      counsellor: s.id,
      name: s.name,
      branch: s.branch,
      target: t && { enrolments: t.enr, revenue: t.rev, conversion: t.conv },
      achieved: {
        enrolments: mine.length,
        revenue: r2(mine.reduce((a, e) => a + e.total - e.tax, 0)),
        leads: ls.length,
        conversion: ls.length ? Math.round((mine.length / ls.length) * 100) : 0,
      },
    };
  });
  return c.json({ month, items: rows });
});

// ------------------------------------------------------------------ notifications & audit
api.get('/notifications', async (c) => {
  const u = c.get('user');
  const r = await c.env.DB.prepare(
    `SELECT data FROM docs WHERE type='notification' AND (branch IS NULL OR branch IN (${inList(u.scope)})) AND (json_type(data,'$.to') IS NULL OR EXISTS (SELECT 1 FROM json_each(docs.data,'$.to') WHERE value=?)) ORDER BY at DESC LIMIT 100`,
  )
    .bind(...u.scope, u.id)
    .all<any>();
  const items = (r.results || [])
    .map((x: any) => JSON.parse(x.data))
    .filter(
      (n: any) => (!n.roles || n.roles.includes(u.role)) && (!n.cslr || u.role !== 'Counsellor' || n.cslr === u.id),
    );
  return c.json({ items, unread: items.filter((n: any) => !n.read).length });
});
api.post('/notifications/read', async (c) => {
  const { ids } = await c.req.json<{ ids: string[] }>();
  const repo = c.get('repo');
  const sc = c.get('user').scope;
  for (const id of (Array.isArray(ids) ? ids : []).slice(0, 200)) {
    if (typeof id !== 'string') continue;
    const n = await repo.get<any>('notification', id);
    if (n && !n.read && (!n.branch || sc.includes(n.branch)) && (!n.to || n.to.includes(c.get('user').id))) {
      n.read = true;
      await repo.put('notification', n);
    }
  }
  return c.json({ ok: true });
});
api.get('/audit', async (c) => {
  need(c, 'audit_logs', 'V');
  const where: string[] = [];
  const binds: unknown[] = [];
  if (c.req.query('ref')) {
    where.push('ref1=?');
    binds.push(c.req.query('ref'));
  }
  return c.json(await list(c, 'audit', where, binds));
});
