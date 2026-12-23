// Leads → Export "with communication log": every WhatsApp message, e-mail and phone call with each lead, oldest
// first – on the lead's row (counts, last contact and the whole log in one cell) and one row per communication for
// the "Communication log" sheet. The communication records are the same ones the lead page shows.
import type { Repo } from '../lib/db';

/** Excel keeps at most 32 767 characters in a cell; the log cell stops before that and says how many are left out. */
const CELL_MAX = 32000;
const TEXT_MAX = 2000; // one message in the row's log cell (the Communication log sheet has the full text)
const CHUNK = 90; // D1 allows 100 bound values per statement

const when = (iso: string, cur?: string) => {
  if (!iso) return '';
  const off = cur === 'INR' ? 330 : 240; // the branch's time, like Received on
  const t = new Date(new Date(iso).getTime() + off * 6e4);
  if (isNaN(t.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}/${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
};
const clean = (s: unknown) =>
  String(s ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
const flat = (s: unknown) => clean(s).replace(/\s*\n\s*/g, ' ');

export interface CommEntry {
  lead: string;
  at: string;
  when: string;
  mode: string; // WhatsApp, Email, SMS, Phone call
  dir: string; // Outgoing / Incoming
  status: string;
  about: string; // template / subject, or the call outcome
  text: string; // message text, or the call notes
  dur: string; // calls: minutes
  by: string;
  remarks: string;
}
export interface LeadComms {
  total: number;
  wa: number;
  email: number;
  calls: number;
  other: number;
  last: string;
  log: string;
  entries: CommEntry[];
}

const modeOf = (ch: unknown) => {
  const c = String(ch || '').trim();
  if (/^whats/i.test(c)) return 'WhatsApp';
  if (/^e-?mail/i.test(c)) return 'Email';
  return c || 'Message';
};

function line(e: CommEntry) {
  const parts = [e.mode, e.dir, e.status];
  if (e.dur) parts.push(e.dur);
  if (e.about) parts.push(e.about);
  if (e.by) parts.push('by ' + e.by);
  let s = `[${e.when}] ${parts.filter(Boolean).join(' · ')}`;
  if (e.text) s += ` – ${e.text.length > TEXT_MAX ? e.text.slice(0, TEXT_MAX) + '…' : e.text}`;
  if (e.remarks) s += ` | Remarks: ${e.remarks}`;
  return s;
}

/** The communications of the given leads, oldest first, keyed by lead id (leads without any are left out). */
export async function leadComms(repo: Repo, leads: { id: string; cur?: string }[]): Promise<Map<string, LeadComms>> {
  const cur = new Map(leads.map((l) => [l.id, l.cur]));
  const staff = await repo.many<any>('staff');
  const sName = new Map(staff.map((s) => [s.id, s.name]));
  const who = (v: unknown) => (v ? sName.get(String(v)) || String(v) : '');
  const ids = leads.map((l) => l.id);
  const recs: { type: 'call' | 'comm'; d: any }[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK),
      q = part.map(() => '?').join(',');
    const [calls, comms] = await Promise.all([
      repo.many<any>('call', `ref1 IN (${q})`, part),
      repo.many<any>('comm', `ref1 IN (${q})`, part),
    ]);
    calls.forEach((d) => recs.push({ type: 'call', d }));
    comms.forEach((d) => recs.push({ type: 'comm', d }));
  }
  const out = new Map<string, LeadComms>();
  for (const { type, d } of recs) {
    if (!d?.lead || !cur.has(d.lead)) continue;
    const c = cur.get(d.lead),
      remarks = d.remark?.text ? flat(d.remark.text) : '';
    const e: CommEntry =
      type === 'call'
        ? {
            lead: d.lead,
            at: d.at || '',
            when: when(d.at, c),
            mode: 'Phone call',
            dir: d.dir || '',
            status: d.status || '',
            about: d.outcome ? 'Outcome: ' + flat(d.outcome) : '',
            text: flat(d.notes),
            dur: d.dur || d.dur === 0 ? `${d.dur} min` : '',
            by: who(d.by),
            remarks,
          }
        : {
            lead: d.lead,
            at: d.at || '',
            when: when(d.at, c),
            mode: modeOf(d.ch),
            dir: d.inbound ? 'Incoming' : 'Outgoing',
            status: d.status || '',
            about: [d.tpl && d.tpl !== 'Inbound' ? flat(d.tpl) : '', d.subject ? 'Subject: ' + flat(d.subject) : '']
              .filter(Boolean)
              .join(' · '),
            text: clean(d.text),
            dur: '',
            by: d.inbound ? '' : who(d.byId) || flat(d.by),
            remarks,
          };
    let g = out.get(d.lead);
    if (!g) out.set(d.lead, (g = { total: 0, wa: 0, email: 0, calls: 0, other: 0, last: '', log: '', entries: [] }));
    g.entries.push(e);
  }
  for (const g of out.values()) {
    g.entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    g.total = g.entries.length;
    for (const e of g.entries) {
      if (e.mode === 'WhatsApp') g.wa++;
      else if (e.mode === 'Email') g.email++;
      else if (e.mode === 'Phone call') g.calls++;
      else g.other++;
    }
    g.last = g.entries.length ? g.entries[g.entries.length - 1].when : '';
    // The row cell: one line per communication, in order; stops before Excel's cell limit
    let log = '';
    for (let i = 0; i < g.entries.length; i++) {
      const l = line({ ...g.entries[i], text: flat(g.entries[i].text) }),
        next = (log ? log + '\n' : '') + l;
      if (next.length > CELL_MAX) {
        log += `\n… ${g.entries.length - i} more – see the Communication log sheet`;
        break;
      }
      log = next;
    }
    g.log = log;
  }
  return out;
}
