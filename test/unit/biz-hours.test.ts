// First-call SLA in branch business hours: time only counts on the branch's working days, inside its hours,
// in its own time zone. 2026-12-09 is a Wednesday.
import { describe, it, expect } from 'vitest';
import {
  parseDays,
  parseHours,
  branchHours,
  bizMinutes,
  bizAdd,
  slaElapsed,
  slaDue,
  SLA_CLOCK,
} from '../../src/domain/biz-hours';

const dubai = { days: 'Sun–Fri', hours: '09:00–19:00', cur: 'AED' }; // 10 h a day, closed Saturday
const india = { days: 'Mon–Sat', hours: '10:00–19:00', cur: 'INR' };
const at = (local: string, off = '+04:00') => new Date(local + off).toISOString();
const cfg = { sla: { mins: 480 } }; // 8 business hours

describe('reading branch working days and hours', () => {
  it('reads the usual ways of writing them', () => {
    expect(parseDays('Sun–Fri')).toEqual([true, true, true, true, true, true, false]);
    expect(parseDays('Mon-Sat')).toEqual([false, true, true, true, true, true, true]);
    expect(parseDays('Fri–Mon')).toEqual([true, true, false, false, false, true, true]); // wraps round the week
    expect(parseDays('Mon, Wed, Fri')).toEqual([false, true, false, true, false, true, false]);
    expect(parseDays('Daily')).toEqual([true, true, true, true, true, true, true]);
    expect(parseDays('weekdays please')).toBeNull();
    expect(parseHours('09:00–19:00')).toEqual({ open: 540, close: 1140 });
    expect(parseHours('9am - 7pm')).toEqual({ open: 540, close: 1140 });
    expect(parseHours('9:30 AM to 6:30 PM')).toEqual({ open: 570, close: 1110 });
    expect(parseHours('19:00–09:00')).toBeNull(); // closes before it opens
  });

  it('falls back to every day 09:00–19:00 when a branch has nothing readable', () => {
    expect(branchHours({ days: '', hours: 'whenever' })).toMatchObject({ open: 540, close: 1140, ok: false });
  });
});

describe('8 business-hour first-call SLA', () => {
  it('a lead before opening (06:29) starts counting at 09:00 – due 17:00 the same day', () => {
    expect(slaDue(cfg, dubai, at('2026-12-09T06:29:00'), 480).toISOString()).toBe(at('2026-12-09T17:00:00'));
    // at 14:00 only 5 business hours have passed, not 7.5
    expect(slaElapsed(cfg, dubai, at('2026-12-09T06:29:00'), at('2026-12-09T14:00:00'))).toBe(300);
  });

  it('a lead mid-afternoon (14:00) uses the rest of today and carries the rest to the next working day', () => {
    // 14:00–19:00 = 5 h today, 3 h tomorrow from 09:00 → 12:00
    expect(slaDue(cfg, dubai, at('2026-12-09T14:00:00'), 480).toISOString()).toBe(at('2026-12-10T12:00:00'));
  });

  it('a lead after closing (20:30) starts counting next morning', () => {
    expect(slaDue(cfg, dubai, at('2026-12-09T20:30:00'), 480).toISOString()).toBe(at('2026-12-10T17:00:00'));
    expect(slaElapsed(cfg, dubai, at('2026-12-09T20:30:00'), at('2026-12-10T08:59:00'))).toBe(0);
  });

  it('skips the branch’s days off', () => {
    // Friday 15:00 → 4 h on Friday; Saturday closed; 4 h on Sunday → Sunday 13:00
    expect(slaDue(cfg, dubai, at('2026-12-11T15:00:00'), 480).toISOString()).toBe(at('2026-12-13T13:00:00'));
    expect(slaElapsed(cfg, dubai, at('2026-12-12T08:00:00'), at('2026-12-12T22:00:00'))).toBe(0);
  });

  it('uses India time for an INR branch', () => {
    // 06:29 IST → counting starts 10:00 IST → 8 h later 18:00 IST
    expect(slaDue(cfg, india, at('2026-12-09T06:29:00', '+05:30'), 480).toISOString()).toBe(
      at('2026-12-09T18:00:00', '+05:30'),
    );
  });

  it('can be switched back to plain clock time', () => {
    const clock = { sla: { mins: 480, biz: SLA_CLOCK } };
    expect(slaDue(clock, dubai, at('2026-12-09T20:30:00'), 480).toISOString()).toBe(at('2026-12-10T04:30:00'));
    expect(slaElapsed(clock, dubai, at('2026-12-09T20:30:00'), at('2026-12-09T22:30:00'))).toBe(120);
  });

  it('adds and measures consistently', () => {
    const h = branchHours(dubai);
    for (const start of ['2026-12-09T06:29:00', '2026-12-09T14:00:00', '2026-12-11T18:59:00', '2026-12-12T11:00:00']) {
      for (const mins of [1, 60, 480, 1440, 5000]) {
        const due = bizAdd(h, at(start), mins);
        expect(Math.round(bizMinutes(h, at(start), due))).toBe(mins);
      }
    }
  });
});
