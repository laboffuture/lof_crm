// B2B Engagement: schools and organisations (accounts), their opportunity through nine stages, quotations with
// Sales Head approval above a discount limit, a communication log per account and each executive's day plan.
//   Rights (Settings → Roles & Permissions): b2b (accounts, pipeline, log, plan), b2b_quotes, b2b_setup.
//   A B2B Sales Executive sees and works only their own accounts; the Sales Head, Management and the System
//   Administrator see everyone's. Accounts belong to a country (UAE / India) and follow the user's branch access.
// Documents: b2b_acc, b2b_opp (one per account), b2b_quote, b2b_act (communication log), b2b_plan (day plan);
// setting 'b2b': stages and probabilities, rate card, discount limit, VAT / GST, executive targets.
import type { Repo } from '../lib/db';
import { nowIso } from '../lib/db';
import { can } from '../lib/auth';
import { HttpError, type User } from '../types';
import { addAudit, notify, r2 } from './core';

export const B2B_HEAD = 'B2B Sales Head';
export const B2B_EXEC = 'B2B Sales Executive';
export const SEGMENTS = ['School', 'Corporate / CSR', 'Government / Authority', 'Community / Club', 'Channel partner'];
export const TIERS = ['Strategic', 'Key', 'Standard', 'Nurture'];
export const SOURCES = [
  'School outreach',
  'Referral',
  'Education event',
  'Inbound website',
  'Tender / RFP',
  'Existing partner',
];
export const LOST_REASONS = [
  'Budget not approved',
  'Chose another provider',
  'Academic calendar already fixed',
  'No response from decision maker',
  'Price too high',
  'Other',
];
export const COMM_TYPES = ['Call', 'Client meeting', 'School visit', 'Demo', 'Email', 'WhatsApp'];
export const PLAN_STATUS = ['Done', 'Not done', 'Rescheduled'];
export const QUOTE_TERMS = [
  '50% on signing, 50% at mid-term',
  '100% advance',
  'Per term, in advance',
  '30 days from invoice',
];
const WON = 'Won',
  LOST = 'Lost';
const COUNTRIES = ['UAE', 'India'];

export function defaultCfg() {
  const st = (n: string, p: number, gate: string) => ({ n, p, gate });
  const it = (id: string, name: string, unit: string, inr: number) => ({ id, name, unit, inr, active: true });
  return {
    stages: [
      st('Prospect', 10, 'Organisation and one contact captured'),
      st('Contacted', 20, 'First meeting or call held with a named person'),
      st('Discovery', 35, 'Grades, student count, timeline and budget owner known'),
      st('Demo / Workshop', 50, 'Demo delivered and feedback recorded'),
      st('Proposal & Quotation', 60, 'Quotation sent to the decision maker'),
      st('Negotiation', 75, 'Scope and price being finalised'),
      st('Agreement / PO', 90, 'MoU or purchase order under signature'),
      st(WON, 100, 'Signed; hand over to operations'),
      st(LOST, 0, 'Reason is mandatory'),
    ],
    items: [
      it('R1', 'In-school STEM programme', 'student / term', 3500),
      it('R2', 'Curriculum integration & lesson plans', 'grade / year', 90000),
      it('R3', 'STEM / space lab set-up', 'lab (one-time)', 900000),
      it('R4', 'Lab on Wheels visit', 'day', 35000),
      it('R5', 'Themed workshop', 'student / session', 500),
      it('R6', 'Teacher training', 'batch (up to 20)', 45000),
      it('R7', 'Competition & space challenge', 'event', 120000),
    ],
    limit: 10, // discount % above which the Sales Head approves the quotation
    tax: { UAE: 5, India: 18 } as Record<string, number>, // VAT / GST on quotations
    targets: {} as Record<string, number>, // executive id → yearly target (INR)
  };
}
export async function b2bCfg(repo: Repo) {
  const s = await repo.setting<any>('b2b');
  const d = defaultCfg();
  const c = { ...d, ...(s || {}), targets: { ...(s?.targets || {}) }, tax: { ...d.tax, ...(s?.tax || {}) } };
  c.items = (Array.isArray(c.items) && c.items.length ? c.items : d.items).map((i: any) => ({
    id: String(i.id),
    name: String(i.name || ''),
    unit: String(i.unit || ''),
    inr: r2(+i.inr || 0),
    active: i.active !== false,
  }));
  return c;
}
/** Offerings that can be chosen for new opportunities and quotation lines. */
export const activeItems = (cfg: any) => cfg.items.filter((i: any) => i.active);

// ---------------------------------------------------------------------------------------------- access
const txt = (v: unknown, max = 200) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
const isExec = (u: User) => u.role === B2B_EXEC;
async function countriesOf(repo: Repo, u: User) {
  const branches = await repo.many<any>('branch');
  const set = new Set<string>();
  for (const b of branches)
    if (u.scope.includes(b.id))
      set.add(
        String(b.country || '')
          .toLowerCase()
          .startsWith('ind')
          ? 'India'
          : 'UAE',
      );
  return set;
}
const needB = (perms: any, u: User, res: string, cap: string, what: string) => {
  if (!can(perms, u, res, cap)) throw new HttpError(403, `${u.role} cannot ${what}`);
};

export interface B2BCtx {
  repo: Repo;
  user: User;
  perms: any;
}
async function visibleAcc(x: B2BCtx, id: string) {
  const a = await x.repo.get<any>('b2b_acc', id);
  if (!a) throw new HttpError(404, 'Account not found');
  const cs = await countriesOf(x.repo, x.user);
  if (!cs.has(a.country) || (isExec(x.user) && a.owner !== x.user.id))
    throw new HttpError(403, 'This account is outside your access');
  return a;
}
async function oppOf(repo: Repo, accId: string) {
  const o = (await repo.many<any>('b2b_opp', 'ref1=?', [accId]))[0];
  if (!o) throw new HttpError(404, 'Opportunity not found');
  return o;
}
const b2bStaff = async (repo: Repo) =>
  (await repo.many<any>('staff')).filter((s) => [B2B_HEAD, B2B_EXEC].includes(s.role) && s.status !== 'Inactive');

/** Everything the B2B screens show, limited to the user's countries and (for an executive) own accounts. */
export async function b2bData(x: B2BCtx) {
  const { repo, user } = x;
  needB(x.perms, user, 'b2b', 'V', 'view B2B accounts');
  const [cfg, cs, staff] = await Promise.all([b2bCfg(repo), countriesOf(repo, user), b2bStaff(repo)]);
  const accs = (await repo.many<any>('b2b_acc')).filter(
    (a) => cs.has(a.country) && (!isExec(user) || a.owner === user.id),
  );
  const ids = new Set(accs.map((a) => a.id));
  const keep = (rows: any[]) => rows.filter((r) => ids.has(r.acc));
  const [opps, quotes, acts, plans] = await Promise.all([
    repo.many<any>('b2b_opp').then(keep),
    can(x.perms, user, 'b2b_quotes', 'V') ? repo.many<any>('b2b_quote').then(keep) : Promise.resolve([] as any[]),
    repo.many<any>('b2b_act', '', [], 'at DESC').then(keep),
    repo.many<any>('b2b_plan').then((r) => r.filter((p) => ids.has(p.acc) && (!isExec(user) || p.by === user.id))),
  ]);
  return {
    cfg,
    acc: accs,
    opps,
    quotes,
    acts,
    plans,
    countries: [...cs],
    team: staff.map((s) => ({ id: s.id, name: s.name, role: s.role, target: +cfg.targets[s.id] || 0 })),
    lists: { SEGMENTS, TIERS, SOURCES, LOST_REASONS, COMM_TYPES, PLAN_STATUS, QUOTE_TERMS },
  };
}

// ---------------------------------------------------------------------------------------------- accounts
const touch = (o: any, by: string, text: string) => {
  o.last = nowIso();
  (o.hist ||= []).push({ at: nowIso(), by, text });
};

export async function createAccount(x: B2BCtx, b: any) {
  const { repo, user } = x;
  needB(x.perms, user, 'b2b', 'C', 'create B2B leads');
  const name = txt(b.name, 160),
    city = txt(b.city, 80),
    country = COUNTRIES.includes(b.country) ? b.country : '';
  if (name.length < 2) throw new HttpError(400, 'Enter the organisation name');
  if (!city) throw new HttpError(400, 'Enter the city');
  if (!country) throw new HttpError(400, 'Choose the country');
  if (!(await countriesOf(repo, user)).has(country)) throw new HttpError(403, `${country} is outside your access`);
  const cn = txt(b.cn, 120),
    cr = txt(b.cr, 80),
    cph = txt(b.cph, 30);
  if (!cn || !cr || !cph) throw new HttpError(400, 'Enter the contact’s name, designation and phone');
  const value = Number(b.value);
  if (b.value === '' || b.value == null || !(value >= 0) || value > 1e10)
    throw new HttpError(400, 'Enter the estimated value');
  const all = await repo.many<any>('b2b_acc');
  const dup = all.find((a) => a.name.toLowerCase() === name.toLowerCase());
  if (dup) throw new HttpError(409, `This organisation already exists (${dup.id})`);
  const staff = await b2bStaff(repo);
  const owner = isExec(user) ? user.id : staff.some((s) => s.id === b.owner) ? b.owner : user.id;
  const cfg = await b2bCfg(repo);
  const offer = activeItems(cfg).some((i: any) => i.name === b.offer) ? b.offer : activeItems(cfg)[0].name;
  const id = 'BA-' + String(await repo.next('b2b_acc')).padStart(3, '0');
  const a = {
    id,
    name,
    seg: SEGMENTS.includes(b.seg) ? b.seg : SEGMENTS[0],
    tier: TIERS.includes(b.tier) ? b.tier : 'Standard',
    city,
    country,
    src: SOURCES.includes(b.src) ? b.src : SOURCES[0],
    owner,
    students: Math.max(0, Math.floor(+b.students || 0)),
    contacts: [{ n: cn, r: cr, ph: cph, em: txt(b.cem, 120), dm: false }],
    at: nowIso(),
    by: user.id,
  };
  const o = {
    id: 'BO-' + String(await repo.next('b2b_opp')).padStart(3, '0'),
    acc: id,
    owner,
    title: offer + ' – AY ' + (new Date().getFullYear() + 1),
    offer,
    stage: 'Prospect',
    value: r2(value),
    exp: new Date(Date.now() + 60 * 864e5).toISOString(),
    next: txt(b.next, 200) || 'Book an introduction meeting',
    nextAt: null,
    last: nowIso(),
    lost: '',
    hist: [{ at: nowIso(), by: user.id, text: 'Opportunity created' }],
  };
  await repo.put('b2b_acc', a);
  await repo.put('b2b_opp', o);
  await addAudit(repo, 'B2B lead created', id, name);
  return { id };
}

export async function updateAccount(x: B2BCtx, id: string, b: any) {
  const { repo, user } = x;
  needB(x.perms, user, 'b2b', 'E', 'edit B2B accounts');
  const a = await visibleAcc(x, id),
    o = await oppOf(repo, id);
  const name = txt(b.name, 160);
  if (name.length < 2) throw new HttpError(400, 'Enter the organisation name');
  const all = await repo.many<any>('b2b_acc');
  const dup = all.find((z) => z.id !== id && z.name.toLowerCase() === name.toLowerCase());
  if (dup) throw new HttpError(409, `This organisation already exists (${dup.id})`);
  const cfg = await b2bCfg(repo);
  Object.assign(a, {
    name,
    seg: SEGMENTS.includes(b.seg) ? b.seg : a.seg,
    tier: TIERS.includes(b.tier) ? b.tier : a.tier,
    city: txt(b.city, 80) || a.city,
    src: SOURCES.includes(b.src) ? b.src : a.src,
    students: Math.max(0, Math.floor(+b.students || 0)),
  });
  // Only the Sales Head (and above) reassigns an account
  if (!isExec(user) && b.owner && b.owner !== a.owner) {
    const staff = await b2bStaff(repo);
    const to = staff.find((s) => s.id === b.owner);
    if (!to) throw new HttpError(400, 'Choose a B2B sales person as owner');
    touch(o, user.id, 'Owner changed: ' + (staff.find((s) => s.id === a.owner)?.name || a.owner) + ' → ' + to.name);
    a.owner = to.id;
    o.owner = to.id;
  }
  if (activeItems(cfg).some((i: any) => i.name === b.offer) && b.offer !== o.offer) {
    o.offer = b.offer;
    o.title = b.offer + ' – AY ' + (new Date().getFullYear() + 1);
  }
  const value = Number(b.value);
  if (b.value !== '' && b.value != null && value >= 0 && value <= 1e10) o.value = r2(value);
  if (b.next != null) o.next = txt(b.next, 200);
  await repo.put('b2b_acc', a);
  await repo.put('b2b_opp', o);
  await addAudit(repo, 'B2B account updated', id, name);
  return { ok: true };
}

export async function addContact(x: B2BCtx, id: string, b: any) {
  needB(x.perms, x.user, 'b2b', 'E', 'edit B2B accounts');
  const a = await visibleAcc(x, id);
  const n = txt(b.n, 120),
    r = txt(b.r, 80);
  if (!n || !r) throw new HttpError(400, 'Enter the name and designation');
  if (a.contacts.length >= 30) throw new HttpError(400, 'At most 30 contacts per account');
  a.contacts.push({ n, r, ph: txt(b.ph, 30), em: txt(b.em, 120), dm: b.dm === true || b.dm === 'Yes' });
  await x.repo.put('b2b_acc', a);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------- stages
const latestQuote = async (repo: Repo, oppId: string) =>
  (await repo.many<any>('b2b_quote', 'ref1=?', [oppId])).sort((p, q) => q.no - p.no || q.ver - p.ver)[0];

async function moveStage(repo: Repo, o: any, to: string, by: string) {
  if (o.stage === to) return;
  const from = o.stage;
  o.stage = to;
  touch(o, by, 'Stage ' + from + ' → ' + to);
  if (to === WON || to === LOST) o.nextAt = null;
  await addAudit(repo, 'B2B stage changed', o.id, from + ' → ' + to);
}
export async function setStage(x: B2BCtx, oppId: string, b: any) {
  const { repo, user } = x;
  needB(x.perms, user, 'b2b', 'E', 'change B2B opportunities');
  const o = await repo.get<any>('b2b_opp', oppId);
  if (!o) throw new HttpError(404, 'Opportunity not found');
  await visibleAcc(x, o.acc);
  const cfg = await b2bCfg(repo);
  const to = String(b.to || '');
  const i = cfg.stages.findIndex((s: any) => s.n === to);
  if (i < 0) throw new HttpError(400, 'Unknown stage');
  if (o.stage === WON || o.stage === LOST) throw new HttpError(409, `This opportunity is already ${o.stage}`);
  if (to === LOST) {
    const why = txt(b.reason, 120);
    if (!LOST_REASONS.includes(why)) throw new HttpError(400, 'Choose the reason it was lost');
    o.lost = why;
    o.next = '';
  } else {
    const pi = cfg.stages.findIndex((s: any) => s.n === 'Proposal & Quotation');
    const q = await latestQuote(repo, o.id);
    if (i > pi && (!q || !['Sent', 'Accepted'].includes(q.status)))
      throw new HttpError(409, `A sent quotation is needed before ${to}`);
  }
  await moveStage(repo, o, to, user.id);
  await repo.put('b2b_opp', o);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------- log & plan
const IN_PERSON = ['Client meeting', 'School visit', 'Demo'];
const dayOk = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
// Day-plan dates and times use the CRM's own time (UAE), the same as every date shown in the CRM and the form inputs
const offOf = (_country: string) => 240;
const todayIn = (country: string) => new Date(Date.now() + offOf(country) * 6e4).toISOString().slice(0, 10);

async function newAct(repo: Repo, accId: string, by: string, f: any) {
  const act = {
    id: 'BC-' + (await repo.next('b2b_act')),
    acc: accId,
    at: nowIso(),
    by,
    type: COMM_TYPES.includes(f.type) ? f.type : 'Call',
    dir: txt(f.dir, 20),
    contact: txt(f.contact, 120),
    dur: Math.max(0, Math.min(1440, Math.floor(+f.dur || 0))),
    subj: txt(f.subj, 160),
    others: txt(f.others, 200),
    lof: txt(f.lof, 120),
    mode: txt(f.mode, 20),
    prog: txt(f.prog, 120),
    aud: Math.max(0, Math.floor(+f.aud || 0)),
    outcome: txt(f.outcome, 120),
    text: String(f.text ?? '')
      .trim()
      .slice(0, 4000),
    fu: f.fu || null,
  };
  await repo.put('b2b_act', act);
  return act;
}
export async function addLog(x: B2BCtx, accId: string, b: any) {
  const { repo, user } = x;
  needB(x.perms, user, 'b2b', 'E', 'log B2B communication');
  const a = await visibleAcc(x, accId),
    o = await oppOf(repo, accId);
  if (!COMM_TYPES.includes(b.type)) throw new HttpError(400, 'Choose the type of communication');
  if (!txt(b.outcome)) throw new HttpError(400, 'Choose the outcome');
  if (String(b.text ?? '').trim().length < 3) throw new HttpError(400, 'Write what was discussed');
  let fu: string | null = null;
  if (b.fu) {
    const t = new Date(b.fu);
    if (isNaN(t.getTime())) throw new HttpError(400, 'Invalid follow-up date');
    fu = t.toISOString();
  }
  await newAct(repo, accId, user.id, { ...b, fu, dir: IN_PERSON.includes(b.type) ? '' : b.dir });
  if (txt(b.next)) o.next = txt(b.next, 200);
  o.last = nowIso();
  if (fu) {
    // the follow-up goes into the account owner's day plan
    o.nextAt = fu;
    const t = new Date(new Date(fu).getTime() + offOf(a.country) * 6e4).toISOString();
    await repo.put('b2b_plan', {
      id: 'BP-' + (await repo.next('b2b_plan')),
      date: t.slice(0, 10),
      time: t.slice(11, 16),
      by: a.owner,
      acc: accId,
      type: 'Call',
      purpose: txt(b.next, 200) || 'Follow-up',
      status: 'Planned',
      result: '',
    });
  }
  await repo.put('b2b_opp', o);
  await addAudit(repo, 'B2B communication logged', accId, b.type + ' · ' + txt(b.outcome));
  return { ok: true };
}

export async function addPlan(x: B2BCtx, b: any) {
  const { repo, user } = x;
  needB(x.perms, user, 'b2b', 'C', 'plan B2B activities');
  const a = await visibleAcc(x, String(b.acc || ''));
  if (!dayOk(b.date)) throw new HttpError(400, 'Choose the date');
  if (b.date < todayIn(a.country)) throw new HttpError(400, 'Plan for today or a later date');
  if (!/^\d{2}:\d{2}$/.test(String(b.time || ''))) throw new HttpError(400, 'Choose the time');
  const purpose = txt(b.purpose, 200);
  if (purpose.length < 3) throw new HttpError(400, 'Write the purpose');
  const p = {
    id: 'BP-' + (await repo.next('b2b_plan')),
    date: b.date,
    time: b.time,
    by: user.id,
    acc: a.id,
    type: COMM_TYPES.includes(b.type) ? b.type : 'Call',
    purpose,
    status: 'Planned',
    result: '',
  };
  await repo.put('b2b_plan', p);
  return { id: p.id };
}
export async function updatePlan(x: B2BCtx, id: string, b: any) {
  const { repo, user } = x;
  const p = await repo.get<any>('b2b_plan', id);
  if (!p) throw new HttpError(404, 'Plan entry not found');
  if (p.by !== user.id) throw new HttpError(403, 'Only the person who planned it updates its status');
  const a = await visibleAcc(x, p.acc);
  if (p.status !== 'Planned') throw new HttpError(409, 'The status is already recorded');
  if (!PLAN_STATUS.includes(b.status)) throw new HttpError(400, 'Choose the status');
  const result = String(b.result ?? '')
    .trim()
    .slice(0, 1000);
  if (result.length < 3) throw new HttpError(400, 'Write what happened, or the reason');
  if (b.status === 'Rescheduled' && !(dayOk(b.date) && b.date > p.date))
    throw new HttpError(400, 'Choose a later date to reschedule to');
  p.status = b.status;
  p.result = result;
  await repo.put('b2b_plan', p);
  if (b.status === 'Done') {
    await newAct(repo, p.acc, user.id, {
      type: p.type,
      dir: IN_PERSON.includes(p.type) ? '' : p.type === 'Email' || p.type === 'WhatsApp' ? 'Sent' : 'Outgoing',
      contact: a.contacts[0]?.n,
      outcome: result.slice(0, 120),
      text: p.purpose + '. ' + result,
    });
    const o = await oppOf(repo, p.acc);
    o.last = nowIso();
    await repo.put('b2b_opp', o);
  }
  if (b.status === 'Rescheduled')
    await repo.put('b2b_plan', {
      ...p,
      id: 'BP-' + (await repo.next('b2b_plan')),
      date: b.date,
      status: 'Planned',
      result: '',
    });
  await addAudit(repo, 'B2B day plan updated', p.id, b.status);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------- quotations
export function quoteTotals(q: any) {
  const sub = r2(q.lines.reduce((a: number, l: any) => a + l.qty * l.rate, 0)),
    d = r2((sub * q.disc) / 100),
    net = r2(sub - d),
    tax = r2((net * q.tax) / 100);
  return { sub, d, net, tax, total: r2(net + tax) };
}

/** New quotation, a revision (new version of an approved / sent / rejected one) or a change to a draft. */
export async function saveQuote(x: B2BCtx, b: any) {
  const { repo, user } = x;
  const cfg = await b2bCfg(repo);
  let q: any = null,
    o: any,
    rev: any = null;
  if (b.edit) {
    needB(x.perms, user, 'b2b_quotes', 'E', 'edit quotations');
    q = await repo.get<any>('b2b_quote', String(b.edit));
    if (!q) throw new HttpError(404, 'Quotation not found');
    if (q.status !== 'Draft') throw new HttpError(409, 'Only a draft can be changed – revise it instead');
    o = await repo.get<any>('b2b_opp', q.opp);
  } else {
    needB(x.perms, user, 'b2b_quotes', 'C', 'create quotations');
    if (b.rev) {
      rev = await repo.get<any>('b2b_quote', String(b.rev));
      if (!rev) throw new HttpError(404, 'Quotation not found');
      if (!['Approved', 'Sent', 'Rejected'].includes(rev.status))
        throw new HttpError(409, 'This quotation cannot be revised');
      o = await repo.get<any>('b2b_opp', rev.opp);
    } else o = await repo.get<any>('b2b_opp', String(b.opp || ''));
  }
  if (!o) throw new HttpError(404, 'Opportunity not found');
  const a = await visibleAcc(x, o.acc);
  if (o.stage === WON || o.stage === LOST) throw new HttpError(409, `This opportunity is already ${o.stage}`);
  const had = new Set([...(q?.lines || []), ...(rev?.lines || [])].map((l: any) => l.item));
  const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 30).map((l: any) => {
    const it = cfg.items.find((i: any) => i.id === l?.item && (i.active || had.has(i.id)));
    if (!it) throw new HttpError(400, 'Choose an offering for every line');
    const qty = Number(l.qty),
      rate = Number(l.rate);
    if (!(qty > 0) || !(rate > 0) || qty > 1e6 || rate > 1e9)
      throw new HttpError(400, 'Every line needs a quantity and rate above zero');
    return { item: it.id, name: it.name, unit: it.unit, qty: r2(qty), rate: r2(rate) };
  });
  if (!lines.length) throw new HttpError(400, 'Add at least one line');
  const disc = Number(b.disc ?? 0);
  if (!(disc >= 0 && disc <= 100)) throw new HttpError(400, 'Discount must be 0 to 100%');
  const valid = Math.floor(Number(b.valid) || 30);
  if (!(valid >= 1 && valid <= 365)) throw new HttpError(400, 'Validity must be 1 to 365 days');
  const status = b.submit ? (disc > cfg.limit ? 'Pending approval' : 'Approved') : 'Draft';
  const fields = {
    lines,
    disc: r2(disc),
    valid,
    terms: QUOTE_TERMS.includes(b.terms) ? b.terms : QUOTE_TERMS[0],
    notes: String(b.notes ?? '')
      .trim()
      .slice(0, 2000),
    status,
    date: nowIso(),
  };
  if (q) Object.assign(q, fields);
  else {
    const no = rev ? rev.no : await repo.next('b2b_quote'),
      ver = rev ? rev.ver + 1 : 1;
    q = {
      id: 'QT-26-' + String(no).padStart(4, '0') + '-v' + ver,
      no,
      ver,
      opp: o.id,
      acc: a.id,
      cur: 'INR', // B2B quotations are always in Indian rupees
      tax: +cfg.tax[a.country] || 0,
      by: user.id,
      ...fields,
    };
    if (rev) {
      rev.status = 'Superseded';
      await repo.put('b2b_quote', rev);
    }
  }
  await repo.put('b2b_quote', q);
  touch(o, user.id, 'Quotation ' + q.id + ' saved: ' + status);
  await repo.put('b2b_opp', o);
  await addAudit(repo, 'B2B quotation saved', q.id, status);
  if (status === 'Pending approval')
    await notify(repo, {
      type: 'b2b',
      sev: 'warn',
      text: `B2B quotation ${q.id} for ${a.name} needs approval (discount ${q.disc}% is above ${cfg.limit}%)`,
      route: { page: 'b2bQuote', id: q.id },
      roles: [B2B_HEAD],
    });
  return { id: q.id, status };
}

/** Approve / reject (Sales Head), mark sent, client accepted / rejected. */
export async function quoteStatus(x: B2BCtx, id: string, b: any) {
  const { repo, user } = x;
  const q = await repo.get<any>('b2b_quote', id);
  if (!q) throw new HttpError(404, 'Quotation not found');
  const a = await visibleAcc(x, q.acc);
  const o = await repo.get<any>('b2b_opp', q.opp);
  const cfg = await b2bCfg(repo);
  const to = String(b.to || '');
  const next: Record<string, string[]> = {
    Draft: ['Pending approval', 'Approved'],
    'Pending approval': ['Approved', 'Rejected'],
    Approved: ['Sent'],
    Sent: ['Accepted', 'Rejected'],
  };
  if (!(next[q.status] || []).includes(to))
    throw new HttpError(409, `A quotation that is ${q.status.toLowerCase()} cannot be marked ${to}`);
  if (q.status === 'Pending approval') {
    needB(x.perms, user, 'b2b_quotes', 'A', 'approve quotations');
    if (q.by === user.id && user.role !== 'System Administrator')
      throw new HttpError(403, 'A quotation is approved by someone other than the person who made it');
    q.decidedBy = user.id;
    q.decidedAt = nowIso();
  } else needB(x.perms, user, 'b2b_quotes', 'E', 'change quotations');
  if (q.status === 'Draft' && to === 'Approved' && q.disc > cfg.limit)
    throw new HttpError(409, `The discount is above ${cfg.limit}% – submit it for approval`);
  q.status = to;
  await repo.put('b2b_quote', q);
  const at = (n: string) => cfg.stages.findIndex((s: any) => s.n === n);
  if (o && o.stage !== WON && o.stage !== LOST) {
    if (to === 'Sent' && at(o.stage) < at('Proposal & Quotation'))
      await moveStage(repo, o, 'Proposal & Quotation', user.id);
    if (to === 'Accepted') {
      o.value = quoteTotals(q).net;
      if (at(o.stage) < at('Agreement / PO')) await moveStage(repo, o, 'Agreement / PO', user.id);
      o.next = 'Get signed MoU / PO';
    }
    touch(o, user.id, 'Quotation ' + q.id + ' marked ' + to);
    await repo.put('b2b_opp', o);
  }
  await addAudit(repo, 'B2B quotation ' + to, q.id, a.name);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------- setup
export async function updateSetup(x: B2BCtx, b: any) {
  const { repo, user } = x;
  needB(x.perms, user, 'b2b_setup', 'E', 'change B2B setup');
  const cfg = await b2bCfg(repo);
  if (Array.isArray(b.stages))
    for (const s of cfg.stages) {
      const n = b.stages.find((z: any) => z && z.n === s.n);
      if (n && s.n !== WON && s.n !== LOST) {
        const p = Number(n.p);
        if (!(p >= 0 && p <= 100)) throw new HttpError(400, 'Probability must be 0 to 100');
        s.p = Math.round(p);
      }
    }
  if (Array.isArray(b.items)) {
    const rate = (v: unknown) => {
      const n = Number(v);
      if (!(n > 0 && n < 1e9)) throw new HttpError(400, 'The rate must be above zero');
      return r2(n);
    };
    for (const n of b.items.slice(0, 50)) {
      if (!n || typeof n !== 'object') continue;
      let it: any = n.id ? (cfg.items as any[]).find((i) => i.id === n.id) : null;
      if (n.id && !it) throw new HttpError(404, 'Offering not found');
      if (!it) {
        // a new offering: name, unit and rate are all needed
        if (!txt(n.name, 80) || !txt(n.unit, 40) || n.inr == null)
          throw new HttpError(400, 'Enter the offering, its unit and its rate');
        const max = Math.max(0, ...(cfg.items as any[]).map((i) => +String(i.id).replace(/\D/g, '') || 0));
        it = { id: 'R' + (max + 1), name: '', unit: '', inr: 0, active: true };
        cfg.items.push(it);
      }
      if (n.name != null) {
        const name = txt(n.name, 80);
        if (!name) throw new HttpError(400, 'Enter the name of the offering');
        if ((cfg.items as any[]).some((i) => i !== it && i.name.toLowerCase() === name.toLowerCase()))
          throw new HttpError(409, 'There is already an offering with this name');
        it.name = name;
      }
      if (n.unit != null) {
        const unit = txt(n.unit, 40);
        if (!unit) throw new HttpError(400, 'Enter the unit (for example student / term)');
        it.unit = unit;
      }
      if (n.inr != null) it.inr = rate(n.inr);
      if (n.active != null) it.active = n.active === true;
    }
    if (!activeItems(cfg).length) throw new HttpError(400, 'Keep at least one offering active');
  }
  if (b.limit != null) {
    const v = Number(b.limit);
    if (!(v >= 0 && v <= 100)) throw new HttpError(400, 'The discount limit must be 0 to 100%');
    cfg.limit = r2(v);
  }
  if (b.targets && typeof b.targets === 'object') {
    const staff = await b2bStaff(repo);
    for (const [k, v] of Object.entries(b.targets)) {
      if (!staff.some((s) => s.id === k && s.role === B2B_EXEC)) continue;
      const n = Number(v);
      if (!(n >= 0 && n < 1e11)) throw new HttpError(400, 'Targets must be 0 or more');
      cfg.targets[k] = Math.round(n);
    }
  }
  await repo.putSetting('b2b', cfg);
  await addAudit(repo, 'B2B setup changed', 'B2B', 'stages, offerings & rates, discount limit or targets');
  return { ok: true };
}
