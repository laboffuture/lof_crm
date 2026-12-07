// 40 / 30 / 30 instalments: the 2nd is due 90 days and the 3rd 150 days after the first payment.
import { describe, it, expect } from 'vitest';
import { setup } from '../helpers/app';
import { buildSched, termProblem } from '../../src/domain/terms';

describe('instalment due days', () => {
  it('sets 0 / 90 / 150 on the 40 / 30 / 30 term', async () => {
    const t = await setup();
    const cfg = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='cfg'"))[0].data);
    const term = cfg.payTerms.find((x: any) => x.split.join() === '40,30,30');
    expect(term.days).toEqual([0, 90, 150]);
    expect(termProblem(term)).toBe('');
    expect(buildSched(term, 1000, '2026-01-01')).toEqual([
      { n: 1, due: '2026-01-01', pct: 40, amt: 400 },
      { n: 2, due: '2026-04-01', pct: 30, amt: 300 },
      { n: 3, due: '2026-05-31', pct: 30, amt: 300 },
    ]);
  });

  it('checks the due days', () => {
    const base = { id: 'PTX', name: 'X', split: [40, 30, 30], gap: 0, minFirst: 40, grace: 7, active: true };
    expect(termProblem({ ...base, days: [0, 90] })).toMatch(/one due day/);
    expect(termProblem({ ...base, days: [5, 90, 150] })).toMatch(/day 0/);
    expect(termProblem({ ...base, days: [0, 150, 90] })).toMatch(/after the one before/);
    // terms without due days still use equal gaps
    expect(buildSched({ ...base, gap: 30 }, 1000, '2026-01-01').map((x) => x.due)).toEqual([
      '2026-01-01',
      '2026-01-31',
      '2026-03-02',
    ]);
  });
});
