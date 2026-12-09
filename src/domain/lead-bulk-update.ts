// Bulk update of existing leads (System Administrator only):
//   1. Leads → Export gives the filtered leads as Excel, Lead ID in column 2 and a check code per row;
//   2. the administrator edits the cells and uploads the same file through Leads → Import leads;
//   3. every row is checked first (dry run), then only the changed cells are saved, each written to the lead's history.
// The Lead ID is the lead's database key. The check code (a hash of the editable fields at export time) catches a
// Lead ID typed onto the wrong row and leads someone changed in the CRM after the export.
import type { Repo } from '../lib/db';
import type { User } from '../types';
import { sha256Hex } from '../lib/crypto';
import { nowIso } from '../lib/db';
import { auditStmt } from './core';
import { IMPORT_CATS, importPhone, parseDay, txt, yesNo } from './lead-import';

export const EXPORT_MAX = 10000;
export const UPDATE_MAX = 2000;

/** The fields an administrator may change through the sheet (key → label used in messages and the history). */
const FIELDS: [string, string][] = [
  ['student', 'Student name'], ['parent', 'Parent name'], ['phone', 'Mobile'], ['email', 'E-mail'],
  ['prog', 'Programme'], ['cat', 'Category'], ['lostReason', 'Lost reason'], ['cslr', 'Counsellor'],
  ['dob', 'Date of birth'], ['school', 'School'], ['grade', 'Grade'], ['curr', 'Curriculum'], ['camp', 'Campaign'],
  ['notes', 'Notes'], ['wa', 'WhatsApp consent'], ['em', 'E-mail consent'], ['ph', 'Phone call consent'],
];

const editable = (l: any): Record<string, any> => ({
  student: l.student || '', parent: l.parent || '', phone: l.phone || '', email: l.email || '', prog: l.prog || '',
  cat: l.cat || '', lostReason: l.lostReason || '', cslr: l.cslr || '', dob: l.dob || '', school: l.school || '',
  grade: l.grade || '', curr: l.curr || '', camp: l.camp && l.camp !== '—' ? l.camp : '', notes: l.notes || '',
  wa: !!l.wa, em: !!l.em, ph: l.ph !== false,
});
/** Check code of a lead's editable fields – the same lead with the same values always gives the same code. */
export async function leadCheck(l: any) {
  return (await sha256Hex(JSON.stringify([l.id, editable(l)]))).slice(0, 12);
}

const yn = (b: boolean) => (b ? 'Yes' : 'No');
const ddmmyyyy = (iso: string, cur?: string) => {
  if (!iso) return '';
  const off = cur === 'INR' ? 330 : 240; // shown in the branch's time, like the import's Received on
  const t = new Date(new Date(iso).getTime() + off * 6e4), p = (n: number) => String(n).padStart(2, '0');
  return `${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}/${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`;
};

/** Rows for the export sheet, in the order of the ids given (the order of the filtered list on screen). */
export async function exportLeads(repo: Repo, ids: string[]) {
  const [branches, programs, staff] = await Promise.all([repo.many<any>('branch'), repo.many<any>('program'), repo.many<any>('staff')]);
  const bById = new Map(branches.map((b) => [b.id, b])), pName = new Map(programs.map((p) => [p.id, p.name])), sName = new Map(staff.map((s) => [s.id, s.name]));
  const rows: any[] = [];
  for (const id of ids) {
    const r = await repo.db.prepare("SELECT data, updated_at FROM docs WHERE type='lead' AND id=?").bind(id).first<{ data: string; updated_at: string }>();
    if (!r) continue;
    const l = JSON.parse(r.data), b = bById.get(l.branch);
    rows.push({
      enq: ddmmyyyy(l.enq, b?.cur), id: l.id, student: l.student || '', parent: l.parent || '', phone: l.phone || '',
      email: l.email || '', branch: b?.name || l.branch || '', prog: l.prog ? pName.get(l.prog) || l.prog : '', cat: l.cat || '',
      lostReason: l.lostReason || '', dob: l.dob || '', school: l.school || '', grade: l.grade || '', curr: l.curr || '',
      src: l.src || '', camp: l.camp && l.camp !== '—' ? l.camp : '', cslr: l.cslr ? sName.get(l.cslr) || l.cslr : '',
      notes: l.notes || '', wa: yn(!!l.wa), em: yn(!!l.em), ph: yn(l.ph !== false), stage: l.stage || '', status: l.status || '',
      updated: ddmmyyyy(r.updated_at, b?.cur), check: await leadCheck(l),
    });
  }
  return rows;
}

export interface UpdateResult {
  row: number; id: string; student: string; status: 'ready' | 'same' | 'conflict' | 'error' | 'updated';
  message: string; changes?: string[];
}

/** Checks every row (dryRun) or saves the changed cells. */
export async function bulkUpdateLeads(repo: Repo, user: User, rows: any[], o: { dryRun: boolean }) {
  const [branches, programs, staff, cfg] = await Promise.all([repo.many<any>('branch'), repo.many<any>('program'), repo.many<any>('staff'), repo.setting<any>('cfg')]);
  const lostReasons: string[] = cfg?.life?.lostReasons || [];
  const counsellors = staff.filter((s) => s.role === 'Counsellor' && s.status !== 'Inactive' && s.access !== 'Disabled');
  const progBy = (v: string) => {
    const k = v.toLowerCase();
    return programs.find((p) => p.active !== false && (String(p.id).toLowerCase() === k || String(p.name).toLowerCase() === k));
  };
  const results: UpdateResult[] = [];
  const planned = new Map<number, { lead: any; next: Record<string, any> }>();
  const seen = new Map<string, number>();

  for (const r of rows) {
    const row = Number(r?.row) || 0, id = txt(r?.id, 40).toUpperCase();
    const res: UpdateResult = { row, id, student: txt(r?.student, 120), status: 'error', message: '' };
    results.push(res);
    if (!id) { res.message = 'Lead ID is missing – rows without a Lead ID are not updated (new leads go through a normal import)'; continue; }
    if (seen.has(id)) { res.message = `Lead ID ${id} is also on row ${seen.get(id)} – each lead can appear only once`; continue; }
    seen.set(id, row);
    const lead = await repo.get<any>('lead', id);
    if (!lead) { res.message = `Lead ${id} not found`; continue; }
    res.student = lead.student;
    const check = txt(r.check, 40);
    if (check) {
      if (check !== (await leadCheck(lead))) {
        res.status = 'conflict';
        res.message = 'Changed in the CRM since the export (or the Lead ID is on the wrong row) – not updated; export again and redo this row';
        continue;
      }
    } else if (txt(r.student, 120).toLowerCase() !== String(lead.student).toLowerCase() && importPhone(r.phone) !== lead.phone) {
      // without the check column, at least the student name or mobile must still match the lead
      res.message = `Lead ID ${id} belongs to ${lead.student} (${lead.phone}) – this row looks like another lead`;
      continue;
    }

    const cur = editable(lead), next: Record<string, any> = { ...cur }, errs: string[] = [];
    const cell = (k: string, n = 200) => txt(r[k], n);
    const has = (k: string) => r[k] != null && cell(k) !== '';
    const clear = (k: string) => cell(k) === '-';
    for (const k of ['student', 'parent']) if (has(k)) { if (clear(k)) errs.push(`${k === 'student' ? 'Student' : 'Parent'} name cannot be emptied`); else next[k] = cell(k, 120); }
    if (has('phone')) {
      const ph = importPhone(r.phone);
      if (clear('phone')) errs.push('Mobile cannot be emptied');
      else if (!/^\+?[\d\s()-]{7,20}$/.test(ph)) errs.push(`Mobile "${cell('phone')}" is not valid`);
      else next.phone = ph;
    }
    if (has('email')) {
      const em = cell('email', 160).toLowerCase();
      if (clear('email')) next.email = '';
      else if (!/^\S+@\S+\.\S+$/.test(em)) errs.push(`E-mail "${em}" is not valid`);
      else next.email = em;
    }
    for (const k of ['school', 'grade', 'curr', 'camp']) if (has(k)) next[k] = clear(k) ? '' : cell(k, k === 'school' ? 160 : 120);
    if (has('notes')) next.notes = clear('notes') ? '' : cell('notes', 2000);
    if (has('dob')) {
      if (clear('dob')) next.dob = '';
      else { const d = parseDay(r.dob); if (!d) errs.push(`Date of birth "${cell('dob')}" is not a date (use 31/05/2014)`); else next.dob = d; }
    }
    if (has('prog')) {
      if (clear('prog')) next.prog = '';
      else {
        const p = progBy(cell('prog'));
        const br = branches.find((b) => b.id === lead.branch);
        if (!p) errs.push(`Programme "${cell('prog')}" not found`);
        else if (br && !(br.programs || []).includes(p.id)) errs.push(`${p.name} is not offered at ${br.name}`);
        else next.prog = p.id;
      }
    }
    if (has('cslr')) {
      const name = cell('cslr').toLowerCase();
      const s = counsellors.find((x) => String(x.name).toLowerCase() === name || String(x.id).toLowerCase() === name);
      if (!s) errs.push(`Counsellor "${cell('cslr')}" not found`);
      else if (s.branch !== lead.branch) errs.push(`${s.name} does not work at this lead's branch`);
      else next.cslr = s.id;
    }
    for (const [k, label] of [['wa', 'WhatsApp consent'], ['em', 'E-mail consent'], ['ph', 'Phone call consent']] as const) {
      if (!has(k)) continue;
      const v = yesNo(r[k], cur[k]);
      if (v === null) errs.push(`${label} must be Yes or No`); else next[k] = v;
    }
    if (has('cat')) {
      const c = IMPORT_CATS[cell('cat').toLowerCase().replace(/[\s_-]+/g, ' ')];
      if (!c) errs.push(`Category "${cell('cat')}" is not valid (use New, Hot, Warm, Cold, No Response or Lost Lead)`);
      else if (c !== cur.cat && lead.status !== 'Open') errs.push(`Lead is ${lead.status} – reopen it in the CRM to change its category`);
      else next.cat = c;
    }
    if (has('lostReason')) next.lostReason = clear('lostReason') ? '' : cell('lostReason', 120);
    if (next.cat === 'Lost Lead' && cur.cat !== 'Lost Lead') {
      if (!next.lostReason) errs.push('A Lost lead needs a Lost reason');
      else if (lostReasons.length && !lostReasons.some((x) => x.toLowerCase() === String(next.lostReason).toLowerCase())) errs.push(`Lost reason "${next.lostReason}" is not one of: ${lostReasons.join(', ')}`);
    }
    if (errs.length) { res.message = errs.join('; '); continue; }

    const shown = (k: string, v: any) =>
      typeof v === 'boolean' ? yn(v)
        : k === 'prog' ? (programs.find((p) => p.id === v)?.name || v || '—')
          : k === 'cslr' ? (staff.find((s) => s.id === v)?.name || v || '—')
            : v === '' ? '—' : String(v);
    const changes = FIELDS.filter(([k]) => next[k] !== cur[k]).map(([k, label]) => `${label}: ${shown(k, cur[k])} → ${shown(k, next[k])}`);
    if (!changes.length) { res.status = 'same'; res.message = 'No changes'; continue; }
    res.status = 'ready';
    res.changes = changes;
    res.message = changes.join('; ');
    planned.set(row, { lead, next });
  }

  const summary = () => ({
    total: results.length,
    ready: results.filter((x) => x.status === 'ready').length,
    same: results.filter((x) => x.status === 'same').length,
    conflicts: results.filter((x) => x.status === 'conflict').length,
    errors: results.filter((x) => x.status === 'error').length,
    updated: results.filter((x) => x.status === 'updated').length,
  });
  if (o.dryRun) return { results, summary: summary() };

  const by = `${user.name} (bulk update)`;
  for (const res of results) {
    if (res.status !== 'ready') continue;
    const { lead: l, next } = planned.get(res.row)!;
    try {
      // re-read: nothing may have changed between the check and now
      const fresh = await repo.get<any>('lead', l.id);
      if (!fresh || (await leadCheck(fresh)) !== (await leadCheck(l))) {
        Object.assign(res, { status: 'conflict', message: 'Changed in the CRM while checking – not updated' });
        continue;
      }
      const now = nowIso(), stmts: D1PreparedStatement[] = [];
      const oldCslr = fresh.cslr || null;
      for (const [k] of FIELDS) fresh[k] = next[k];
      if (!fresh.camp) fresh.camp = '—';
      if (!fresh.cslr) fresh.cslr = null;
      if (next.cat === 'Lost Lead' && l.cat !== 'Lost Lead') { fresh.status = 'Lost'; fresh.origCat = l.cat; }
      if (fresh.cslr !== oldCslr) {
        fresh.assign = fresh.assign || [];
        fresh.assign.push({ at: now, from: oldCslr || '', to: fresh.cslr, by, how: 'Manual', reason: 'Bulk update' });
        // the lead's open tasks and opportunities move with it, as when reassigning on screen
        const tasks = await repo.many<any>('task', 'ref1=? AND status=?', [fresh.id, 'Pending']);
        const opps = (await repo.many<any>('opp', 'ref1=?', [fresh.id])).filter((x) => !['Enrolled', 'Lost'].includes(x.stage));
        for (const t of tasks) { t.cslr = fresh.cslr; stmts.push(await repo.putStmt('task', t)); }
        for (const op of opps) { op.cslr = fresh.cslr; stmts.push(await repo.putStmt('opp', op)); }
      }
      if (fresh.status === 'Lost' && l.status !== 'Lost') {
        for (const t of await repo.many<any>('task', 'ref1=? AND status=?', [fresh.id, 'Pending'])) { t.status = 'Cancelled'; stmts.push(await repo.putStmt('task', t)); }
      }
      fresh.events = fresh.events || [];
      fresh.events.push({ at: now, type: 'sys', text: 'Bulk update: ' + res.changes!.join('; '), by });
      fresh.last = now;
      stmts.push(await repo.putStmt('lead', fresh));
      stmts.push(await auditStmt(repo, 'Lead updated (bulk)', fresh.id, res.changes!.join('; ').slice(0, 1500), user.name));
      await repo.db.batch(stmts);
      Object.assign(res, { status: 'updated', message: 'Updated – ' + res.changes!.join('; ') });
    } catch (e: any) {
      Object.assign(res, { status: 'error', message: String(e?.message || e).slice(0, 300) });
    }
  }
  const s = summary();
  await (await auditStmt(repo, 'Leads bulk-updated', 'Bulk update', `${s.updated} updated, ${s.same} unchanged, ${s.conflicts} changed in the CRM since the export, ${s.errors} with errors (of ${s.total} rows)`, user.name)).run();
  return { results, summary: s };
}
