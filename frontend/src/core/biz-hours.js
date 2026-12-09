/* Branch business hours for the first-call SLA – the same rules as src/domain/biz-hours.ts (keep the two in step).
   Time only counts on the branch's working days, inside its operational hours, in the branch's time zone. */
const BIZ_DAY = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const SLA_BIZ = 'Branch working days and hours';
const SLA_CLOCK = '24 hours (clock time)';
function parseDays(text) {
  const s = String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/\bto\b/g, '-')
    .trim();
  if (!s) return null;
  if (/^(daily|all days|every day|all week|7 days)$/.test(s)) return [true, true, true, true, true, true, true];
  const days = [false, false, false, false, false, false, false];
  const day = (w) => BIZ_DAY[w.slice(0, 3)];
  const parts = s
    .split(/[,&/;]|\band\b/)
    .map((x) => x.trim())
    .filter(Boolean);
  for (const part of parts) {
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
function parseHours(text) {
  const s = String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/\bto\b/g, '-')
    .replace(/\s+/g, '');
  const m = s.match(/^(\d{1,2})(?:[:.](\d{2}))?(am|pm)?-(\d{1,2})(?:[:.](\d{2}))?(am|pm)?$/);
  if (!m) return null;
  const t = (h, mi, ap) => {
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
  if (!(open >= 0) || !(close > open) || close > 1440) return null;
  return { open, close };
}
function branchHours(b) {
  const days = parseDays(b && b.days),
    hours = parseHours(b && b.hours);
  const india = b && (b.cur === 'INR' || b.country === 'India');
  return {
    days: days || [true, true, true, true, true, true, true],
    open: hours ? hours.open : 540,
    close: hours ? hours.close : 1140,
    offset: india ? 330 : 240,
    ok: !!days && !!hours,
  };
}
const _bizDayStart = (h, t) => Math.floor((t + h.offset * 6e4) / 864e5) * 864e5 - h.offset * 6e4;
const _bizWeekday = (h, start) => new Date(start + h.offset * 6e4).getUTCDay();
function bizMinutes(h, from, to) {
  const a = new Date(from).getTime(),
    z = new Date(to).getTime();
  if (!(z > a)) return 0;
  let sum = 0;
  for (let d = _bizDayStart(h, a), n = 0; d < z && n < 800; d += 864e5, n++) {
    if (!h.days[_bizWeekday(h, d)]) continue;
    const s = Math.max(a, d + h.open * 6e4),
      e = Math.min(z, d + h.close * 6e4);
    if (e > s) sum += e - s;
  }
  return sum / 6e4;
}
function bizAdd(h, from, mins) {
  const a = new Date(from).getTime();
  let left = Math.max(0, mins) * 6e4;
  for (let d = _bizDayStart(h, a), n = 0; n < 800; d += 864e5, n++) {
    if (!h.days[_bizWeekday(h, d)]) continue;
    const s = Math.max(a, d + h.open * 6e4),
      e = d + h.close * 6e4;
    if (e <= s) continue;
    if (left <= e - s) return new Date(s + left);
    left -= e - s;
  }
  return new Date(a + mins * 6e4);
}
const slaUsesBizHours = () => !(S.cfg && S.cfg.sla && S.cfg.sla.biz === SLA_CLOCK);
const slaBranch = (id) => (S.branches || []).find((b) => b.id === id);
/** Minutes of SLA time between `from` and `to` for a lead of this branch. */
function slaElapsed(branchId, from, to) {
  return slaUsesBizHours()
    ? bizMinutes(branchHours(slaBranch(branchId)), from, to)
    : Math.max(0, (new Date(to) - new Date(from)) / 6e4);
}
/** When an SLA of `mins` minutes that started at `from` runs out. */
function slaDue(branchId, from, mins) {
  return slaUsesBizHours()
    ? bizAdd(branchHours(slaBranch(branchId)), from, mins)
    : new Date(new Date(from).getTime() + mins * 6e4);
}
window.lofBiz = { parseDays, parseHours, branchHours, bizMinutes, bizAdd };
