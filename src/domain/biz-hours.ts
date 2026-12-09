// Business hours of a branch, for the first-call SLA: time only counts on the branch's working days, inside its
// operational hours, in the branch's own time zone. A lead that comes in at night starts its SLA clock when the
// branch opens; one that comes in mid-afternoon uses what is left of today and carries the rest to the next working day.
//
// The branch keeps these as text (Settings → Branches): Working days "Sun–Fri", "Mon–Sat", "Mon, Wed, Fri", "Daily";
// Operational hours "09:00–19:00", "9am-7pm", "9:30 AM - 6:30 PM". The same rules run in the browser
// (frontend/src/core/biz-hours.js) – keep the two in step.

export interface BizHours {
  days: boolean[];
  open: number;
  close: number;
  offset: number;
  ok: boolean;
}

const DAY: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const ALL = [true, true, true, true, true, true, true];
const DEFAULT_OPEN = 9 * 60,
  DEFAULT_CLOSE = 19 * 60;

/** "Sun–Fri" → [Sun..Fri] on. Null when it cannot be read. */
export function parseDays(text: unknown): boolean[] | null {
  const s = String(text ?? '')
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/\bto\b/g, '-')
    .trim();
  if (!s) return null;
  if (/^(daily|all days|every day|all week|7 days)$/.test(s)) return ALL.slice();
  const days = [false, false, false, false, false, false, false];
  const day = (w: string) => DAY[w.slice(0, 3)];
  for (const part of s
    .split(/[,&/;]|\band\b/)
    .map((x) => x.trim())
    .filter(Boolean)) {
    const m = part.match(/^([a-z]+)\s*-\s*([a-z]+)$/);
    if (m) {
      const a = day(m[1]),
        b = day(m[2]);
      if (a == null || b == null) return null;
      for (let i = a; ; i = (i + 1) % 7) {
        days[i] = true;
        if (i === b) break;
      }
    } else {
      for (const w of part.split(/\s+/)) {
        const d = day(w);
        if (d == null) return null;
        days[d] = true;
      }
    }
  }
  return days.some(Boolean) ? days : null;
}

/** "09:00–19:00" / "9am-7pm" → minutes after midnight. Null when it cannot be read or closes before it opens. */
export function parseHours(text: unknown): { open: number; close: number } | null {
  const s = String(text ?? '')
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/\bto\b/g, '-')
    .replace(/\s+/g, '');
  const m = s.match(/^(\d{1,2})(?:[:.](\d{2}))?(am|pm)?-(\d{1,2})(?:[:.](\d{2}))?(am|pm)?$/);
  if (!m) return null;
  const t = (h: string, mi: string | undefined, ap: string | undefined) => {
    let hh = +h;
    if (ap) {
      if (hh < 1 || hh > 12) return NaN;
      hh = (hh % 12) + (ap === 'pm' ? 12 : 0);
    }
    const mm = +(mi || 0);
    return hh <= 24 && mm < 60 ? hh * 60 + mm : NaN;
  };
  const open = t(m[1], m[2], m[3]),
    close = t(m[4], m[5], m[6]);
  if (!(open >= 0) || !(close > open) || close > 24 * 60) return null;
  return { open, close };
}

/** The branch's hours; unreadable or empty fields fall back to every day 09:00–19:00 (ok: false says so). */
export function branchHours(b: any): BizHours {
  const days = parseDays(b?.days),
    hours = parseHours(b?.hours);
  const india = b?.cur === 'INR' || b?.country === 'India';
  return {
    days: days || ALL.slice(),
    open: hours ? hours.open : DEFAULT_OPEN,
    close: hours ? hours.close : DEFAULT_CLOSE,
    offset: india ? 330 : 240, // minutes ahead of UTC: India +05:30, UAE +04:00 (no daylight saving in either)
    ok: !!days && !!hours,
  };
}

const MIN = 6e4,
  DAY_MS = 864e5,
  MAX_DAYS = 800;
/** Start of the branch-local calendar day that contains t, as a UTC timestamp. */
const dayStart = (h: BizHours, t: number) => Math.floor((t + h.offset * MIN) / DAY_MS) * DAY_MS - h.offset * MIN;
const weekday = (h: BizHours, start: number) => new Date(start + h.offset * MIN).getUTCDay();

/** Business minutes between two moments (0 when `to` is not after `from`). */
export function bizMinutes(h: BizHours, from: string | number | Date, to: string | number | Date): number {
  const a = new Date(from).getTime(),
    z = new Date(to).getTime();
  if (!(z > a)) return 0;
  let sum = 0;
  for (let d = dayStart(h, a), n = 0; d < z && n < MAX_DAYS; d += DAY_MS, n++) {
    if (!h.days[weekday(h, d)]) continue;
    const s = Math.max(a, d + h.open * MIN),
      e = Math.min(z, d + h.close * MIN);
    if (e > s) sum += e - s;
  }
  return sum / MIN;
}

/** The moment `mins` business minutes after `from` (e.g. when the first call is due). */
export function bizAdd(h: BizHours, from: string | number | Date, mins: number): Date {
  const a = new Date(from).getTime();
  let left = Math.max(0, mins) * MIN;
  for (let d = dayStart(h, a), n = 0; n < MAX_DAYS; d += DAY_MS, n++) {
    if (!h.days[weekday(h, d)]) continue;
    const s = Math.max(a, d + h.open * MIN),
      e = d + h.close * MIN;
    if (e <= s) continue;
    if (left <= e - s) return new Date(s + left);
    left -= e - s;
  }
  return new Date(a + mins * MIN);
}

/** SLA counting (Configuration → SLA & Follow-ups → First-call SLA): branch business hours unless switched to clock time. */
export const SLA_BIZ = 'Branch working days and hours';
export const SLA_CLOCK = '24 hours (clock time)';
export const slaUsesBizHours = (cfg: any) => cfg?.sla?.biz !== SLA_CLOCK;

/** Minutes of SLA time used up between the enquiry and `to`. */
export function slaElapsed(cfg: any, branch: any, from: string | number | Date, to: string | number | Date): number {
  return slaUsesBizHours(cfg)
    ? bizMinutes(branchHours(branch), from, to)
    : Math.max(0, (new Date(to).getTime() - new Date(from).getTime()) / MIN);
}
/** When an SLA of `mins` minutes that started at `from` runs out. */
export function slaDue(cfg: any, branch: any, from: string | number | Date, mins: number): Date {
  return slaUsesBizHours(cfg)
    ? bizAdd(branchHours(branch), from, mins)
    : new Date(new Date(from).getTime() + mins * MIN);
}
