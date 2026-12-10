// Leads → Export, edit in Excel, upload through Import leads: the Lead ID (the database key) finds each lead, only the
// changed cells are saved, and the check code stops stale or mismatched rows. System Administrator only.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});
const exp = async (ids: string[], email = USERS.admin) =>
  t.call('POST', '/api/v1/leads/export', { token: await t.login(email), body: { ids } });
const upd = async (rows: any[], dryRun = false, email = USERS.admin) =>
  t.call('POST', '/api/v1/leads/bulk-update', { token: await t.login(email), body: { rows, dryRun } });
const A = 'LD-26-1001';

describe('lead export and bulk update', () => {
  it('is for the System Administrator only', async () => {
    for (const who of [USERS.hassan, USERS.nadia, USERS.priya, USERS.khalid]) {
      expect((await exp([A], who)).status).toBe(403);
      expect((await upd([{ row: 2, id: A }], true, who)).status).toBe(403);
    }
  });

  it('exports the given leads with the Lead ID and a check code, and audits the export', async () => {
    const r = await exp([A]);
    expect(r.status, r.text).toBe(200);
    const row = r.body.rows[0];
    expect(row).toMatchObject({ id: A, student: (await doc(t, 'lead', A)).student });
    expect(row.check).toMatch(/^2-[0-9a-f]{12}$/);
    expect(row.enq).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/);
    expect(
      await t.sql("SELECT id FROM docs WHERE type='audit' AND json_extract(data,'$.act')='Leads exported'"),
    ).toHaveLength(1);
  });

  it('checks first, then saves only the changed cells and writes them to the lead history', async () => {
    const row = { ...(await exp([A])).body.rows[0], row: 2 };
    const before = await doc(t, 'lead', A);
    const edited = { ...row, parent: 'Changed Parent', school: 'New School' };
    const dry = await upd([edited], true);
    expect(dry.body.summary).toMatchObject({ ready: 1, errors: 0 });
    expect(dry.body.results[0].changes).toEqual([
      `Parent name: ${before.parent} → Changed Parent`,
      expect.stringMatching(/^School: .* → New School$/),
    ]);
    expect((await doc(t, 'lead', A)).parent).toBe(before.parent); // nothing saved by the check

    const go = await upd([edited]);
    expect(go.body.summary.updated).toBe(1);
    const after = await doc(t, 'lead', A);
    expect(after).toMatchObject({
      parent: 'Changed Parent',
      school: 'New School',
      student: before.student,
      phone: before.phone,
    });
    expect(after.events.at(-1).text).toMatch(/^Bulk update: Parent name/);
    // the same file again: the lead changed since that export, so it is refused
    expect((await upd([edited], true)).body.results[0].status).toBe('conflict');
  });

  it('leaves unchanged rows alone and refuses rows with a wrong, missing or repeated Lead ID', async () => {
    const [a, b] = (await exp([A, 'LD-26-1002'])).body.rows;
    const r = await upd(
      [
        { ...a, row: 2 }, // no changes
        { ...a, row: 3, id: 'LD-26-1002', parent: 'X' }, // check code of another lead
        { ...b, row: 4, id: '' },
        { ...b, row: 5, id: 'LD-26-999999' },
        { ...a, row: 6 }, // A again
      ],
      true,
    );
    const by = Object.fromEntries(r.body.results.map((x: any) => [x.row, x]));
    expect(by[2].status).toBe('same');
    expect(by[3].status).toBe('conflict');
    expect(by[4].message).toMatch(/Lead ID is missing/);
    expect(by[5].message).toMatch(/not found/);
    expect(by[6].message).toMatch(/also on row 2/);
  });

  it('validates the cells like the import (mobile, programme, category, lost reason)', async () => {
    const a = { ...(await exp([A])).body.rows[0], row: 2 };
    const r = await upd(
      [{ ...a, phone: 'call me', prog: 'Underwater Basket Weaving', cat: 'Lost Lead', lostReason: '' }],
      true,
    );
    expect(r.body.results[0].message).toMatch(/Mobile .* not valid.*Programme .* not found.*needs a Lost reason/);
  });

  it('marks a lead lost with its reason and cancels its open tasks', async () => {
    const a = { ...(await exp([A])).body.rows[0], row: 2 };
    const cfg = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='cfg'"))[0].data);
    const reason = cfg.life.lostReasons[0];
    const go = await upd([{ ...a, cat: 'Lost Lead', lostReason: reason }]);
    expect(go.body.summary.updated, JSON.stringify(go.body.results)).toBe(1);
    expect(await doc(t, 'lead', A)).toMatchObject({ cat: 'Lost Lead', status: 'Lost', lostReason: reason });
    expect(await t.sql("SELECT id FROM docs WHERE type='task' AND ref1=? AND status='Pending'", A)).toHaveLength(0);
  });

  it('treats every column except the Lead ID as editable – e.g. a changed Source is a change', async () => {
    const a = { ...(await exp([A])).body.rows[0], row: 2 };
    expect((await upd([a], true)).body.results[0].status).toBe('same'); // the export as it is: nothing to do
    const cfg = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='cfg'"))[0].data);
    const other = cfg.sources.map((x: any) => x.n).find((n: string) => n !== a.src);
    const r = await upd([{ ...a, src: other, enq: '01/12/2026 10:15:00', stage: 'Contacted' }]);
    expect(r.body.summary.updated, JSON.stringify(r.body.results)).toBe(1);
    expect(r.body.results[0].message).toMatch(new RegExp(`Source: ${a.src} → ${other}`));
    const l = await doc(t, 'lead', A);
    expect(l).toMatchObject({ src: other, stage: 'Contacted' });
    expect(l.enq).toBe('2026-12-01T06:15:00.000Z'); // 10:15 UAE time
  });

  it('moves a lead to another branch only with a programme and counsellor that fit it', async () => {
    const a = { ...(await exp([A])).body.rows[0], row: 2 };
    const before = await doc(t, 'lead', A);
    const sc = JSON.parse((await t.sql<any>("SELECT data FROM docs WHERE type='branch' AND id='SPC'"))[0].data);
    const keepsCslr = await upd([{ ...a, branch: sc.name, prog: '-' }], true);
    if (before.cslr) expect(keepsCslr.body.results[0].message).toMatch(/does not work at/);
    const r = await upd([{ ...a, branch: sc.name, prog: '-', cslr: '-' }]);
    expect(r.body.summary.updated, JSON.stringify(r.body.results)).toBe(1);
    expect(await doc(t, 'lead', A)).toMatchObject({ branch: 'SPC', prog: '', cslr: null });
    // the lead's tasks follow it to the new branch
    const tasks = await t.sql<any>("SELECT branch FROM docs WHERE type='task' AND ref1=?", A);
    for (const x of tasks) expect(x.branch).toBe('SPC');
  });

  it('applies the status rules: Lost needs a reason, Converted only through an opportunity, reopening works', async () => {
    const a = { ...(await exp([A])).body.rows[0], row: 2 };
    const cfg = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='cfg'"))[0].data);
    expect((await upd([{ ...a, status: 'Lost' }], true)).body.results[0].message).toMatch(/needs a Lost reason/);
    expect((await upd([{ ...a, status: 'Converted' }], true)).body.results[0].message).toMatch(/Create opportunity/);
    const lost = await upd([{ ...a, status: 'Lost', lostReason: cfg.life.lostReasons[0] }]);
    expect(lost.body.summary.updated, JSON.stringify(lost.body.results)).toBe(1);
    expect(await doc(t, 'lead', A)).toMatchObject({ status: 'Lost', cat: 'Lost Lead' });
    const b = { ...(await exp([A])).body.rows[0], row: 2 };
    const open = await upd([{ ...b, status: 'Open' }]);
    expect(open.body.summary.updated, JSON.stringify(open.body.results)).toBe(1);
    expect((await doc(t, 'lead', A)).status).toBe('Open');
    expect((await doc(t, 'lead', A)).cat).not.toBe('Lost Lead');
  });

  it('still accepts a sheet exported before every column was editable (old check code)', async () => {
    const a = { ...(await exp([A])).body.rows[0], row: 2 };
    const { sha256Hex } = await import('../../src/lib/crypto');
    const l = await doc(t, 'lead', A);
    const v1 = { student: l.student || '', parent: l.parent || '', phone: l.phone || '', email: l.email || '', prog: l.prog || '', cat: l.cat || '', lostReason: l.lostReason || '', cslr: l.cslr || '', dob: l.dob || '', school: l.school || '', grade: l.grade || '', curr: l.curr || '', camp: l.camp && l.camp !== '—' ? l.camp : '', notes: l.notes || '', wa: !!l.wa, em: !!l.em, ph: l.ph !== false };
    const oldCode = (await sha256Hex(JSON.stringify([l.id, v1]))).slice(0, 12);
    const r = await upd([{ ...a, check: oldCode, parent: 'Old File Parent' }], true);
    expect(r.body.results[0].status, JSON.stringify(r.body.results)).toBe('ready');
  });
});
