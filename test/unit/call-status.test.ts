// Call dashboard: what happened to a planned call, on the day it was planned for, in the branch's own time.
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

const code = readFileSync(new URL('../../frontend/src/core/call-status.js', import.meta.url), 'utf8');
const { callStatuses, isCallTask } = new Function(code + ';return { callStatuses, isCallTask }')();
const DXB = 240,
  IND = 330;
const NOW = Date.parse('2026-12-16T12:40:00+04:00');
const at = (day: number, time: string) => `2026-12-${day}T${time}:00+04:00`;
const task = (id: string, due: string, over: any = {}) => ({
  id,
  type: 'Follow-up call',
  due,
  status: 'Pending',
  ...over,
});
const st = (tasks: any[], tries: any[] = [], off = DXB, now = NOW) =>
  Object.fromEntries([...callStatuses(tasks, tries, off, now)].map(([k, v]: any) => [k, v.st]));

describe('status of a planned call', () => {
  it('is pending until 30 minutes after the planned time, then overdue', () => {
    expect(st([task('a', at(16, '12:15')), task('b', at(16, '12:05')), task('c', at(15, '18:00'))])).toEqual({
      a: 'Pending',
      b: 'Overdue',
      c: 'Overdue',
    });
  });

  it('takes the best result of several attempts and counts the call once', () => {
    const t = task('a', at(16, '10:00'));
    const miss = { at: at(16, '10:02'), ok: false, status: 'Busy' };
    expect(st([t], [miss])).toEqual({ a: 'Not reached' });
    expect(st([t], [{ at: at(16, '11:00'), ok: true }, miss])).toEqual({ a: 'Connected' });
  });

  it('keeps a missed call on its day when the call was made a day later', () => {
    const t = task('a', at(15, '10:00'), { status: 'Done', outcome: 'Interested', doneAt: at(16, '09:00') });
    const r = callStatuses([t], [{ at: at(16, '09:00'), ok: true, task: 'a' }], DXB, NOW).get('a');
    expect(r.st).toBe('Overdue');
    expect(r.late).toHaveLength(1);
    // Older calls have no link: matched by the outcome
    const old = { ...t, doneAt: undefined };
    expect(st([old], [{ at: at(16, '09:00'), ok: true, outcome: 'Interested' }])).toEqual({ a: 'Overdue' });
  });

  it('gives a call to the planned call of the same day, even if it closed an older one', () => {
    const a = task('a', at(14, '10:00'), { status: 'Done', outcome: 'Interested', doneAt: at(16, '10:05') });
    const b = task('b', at(16, '10:00'));
    const tries = [
      { at: at(14, '10:00'), ok: false, task: 'a' },
      { at: at(16, '10:05'), ok: true, task: 'a', outcome: 'Interested' },
    ];
    expect(st([a, b], tries)).toEqual({ a: 'Not reached', b: 'Connected' });
  });

  it('counts a call made early, but not an early attempt that left the call open', () => {
    const due = at(17, '10:00');
    expect(st([task('a', due, { status: 'Done' })], [{ at: at(16, '10:00'), ok: true, task: 'a' }])).toEqual({
      a: 'Connected',
    });
    expect(st([task('a', due)], [{ at: at(16, '10:00'), ok: false, task: 'a' }])).toEqual({ a: 'Pending' });
  });

  it('completed with "No answer" or "Wrong number" is not reached, whatever happens later', () => {
    for (const outcome of ['No answer', 'Wrong number']) {
      const a = task('a', at(16, '10:00'), { status: 'Done', outcome, doneAt: at(16, '10:05') });
      const miss = { at: at(16, '10:05'), ok: false, task: 'a', outcome };
      expect(st([a], [miss])).toEqual({ a: 'Not reached' });
      // Reached later the same day: that call belongs to the follow-up it closed
      const b = task('b', at(18, '10:00'), { status: 'Done', outcome: 'Interested', doneAt: at(16, '12:00') });
      const r = callStatuses([a, b], [miss, { at: at(16, '12:00'), ok: true, task: 'b' }], DXB, NOW);
      expect([r.get('a').st, r.get('a').tries.length]).toEqual(['Not reached', 1]);
      expect([r.get('b').st, r.get('b').tries.length]).toEqual(['Connected', 1]);
      // Completed a day after the planned day
      const late = { ...a, doneAt: at(17, '10:05') };
      expect(st([late], [{ ...miss, at: at(17, '10:05') }])).toEqual({ a: 'Not reached' });
    }
  });

  it('rescheduled on the day counts as rescheduled, rescheduled a day later stays overdue', () => {
    const t = (day: number) => task('a', at(15, '10:00'), { status: 'Rescheduled', resched: { at: at(day, '09:30') } });
    expect(st([t(15)])).toEqual({ a: 'Rescheduled' });
    expect(st([t(16)])).toEqual({ a: 'Overdue' });
  });

  it('leaves out a call cancelled before any attempt, not one that was tried', () => {
    const t = [task('a', at(15, '10:00'), { status: 'Cancelled' })];
    expect(st(t)).toEqual({ a: '' });
    expect(st(t, [{ at: at(15, '10:01'), ok: false }])).toEqual({ a: 'Not reached' });
  });

  it('a finished call without a call record counts by its outcome', () => {
    expect(
      st([
        task('b', at(15, '11:00'), { status: 'Done', outcome: 'Conversation logged' }),
        task('c', at(15, '12:00'), { status: 'Done', outcome: 'No answer' }),
      ]),
    ).toEqual({ b: 'Connected', c: 'Not reached' });
  });

  it('uses the day of the branch', () => {
    // 23:45 in Dubai on the 15th is 01:15 in India on the 16th
    const now = Date.parse('2026-12-15T23:45:00+04:00');
    const t = [task('a', '2026-12-16T00:30:00+05:30')];
    expect(st(t, [{ at: '2026-12-15T23:30:00+04:00', ok: true }], IND, now)).toEqual({ a: 'Connected' });
    expect(st(t, [{ at: '2026-12-15T23:30:00+05:30', ok: true }], IND, now)).toEqual({ a: 'Overdue' });
  });

  it('only follow-ups that are calls', () => {
    const types = ['First call', 'Follow-up call', 'Scheduled call', 'Centre visit', 'WhatsApp follow-up'];
    expect(types.filter((type) => isCallTask({ type, due: at(16, '10:00') }))).toEqual(types.slice(0, 3));
  });
});
