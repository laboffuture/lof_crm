// Bulk lead import (Leads → Import leads): check every row first, then create them with the normal lead logic.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';
import { parseDay, parseReceived, importPhone } from '../../src/domain/lead-import';

let t: TestCtx;
beforeEach(async () => { t = await setup(); });
const imp = async (body: any, email = USERS.hassan) => t.call('POST', '/api/v1/leads/import', { token: await t.login(email), body });
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({
  row: i + 2, enq: '20/11/2026 19:09:12', student: `Import Kid ${i + 1}`, parent: `Import Parent ${i + 1}`, phone: `+971 55 ${String(700000 + i).padStart(7, '0')}`,
  email: `import${i + 1}@example.com`, branch: 'Al Karama', prog: 'Robotics', dob: '31/05/2014',
}));
const leadsNamed = async (prefix: string) => (await t.sql<any>("SELECT data FROM docs WHERE type='lead' AND json_extract(data,'$.student') LIKE ?", prefix + '%')).map((x) => JSON.parse(x.data));

describe('bulk lead import', () => {
  it('checks first (nothing created), then creates all 100 rows as leads', async () => {
    const r = await imp({ rows: rows(100), dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body.summary).toMatchObject({ total: 100, ready: 100, errors: 0, duplicates: 0 });
    expect(await leadsNamed('Import Kid')).toHaveLength(0);

    const before = (await t.sql("SELECT id FROM docs WHERE type='comm'")).length;
    const go = await imp({ rows: rows(100), dryRun: false });
    expect(go.body.summary.created).toBe(100);
    const made = await leadsNamed('Import Kid');
    expect(made).toHaveLength(100);
    const one = made.find((l) => l.student === 'Import Kid 1');
    expect(one.enq).toBe('2026-11-20T15:09:12.000Z'); // Received on, Dubai time
    expect(one).toMatchObject({ branch: 'KRM', prog: 'ROB', status: 'Open', stage: 'New Lead', src: 'Walk-in', cat: 'New', dob: '2014-05-31', camp: 'Bulk import' });
    expect(go.body.results[0]).toMatchObject({ status: 'created', id: one.id });
    // no automatic welcome messages unless chosen; one summary notification instead of 100
    expect((await t.sql("SELECT id FROM docs WHERE type='comm'")).length).toBe(before);
    const n = await t.sql<any>("SELECT data FROM docs WHERE type='notification' AND json_extract(data,'$.text') LIKE '100 leads imported%'");
    expect(n).toHaveLength(1);
    const audit = await t.sql<any>("SELECT data FROM docs WHERE type='audit' AND json_extract(data,'$.act')='Leads imported'");
    expect(audit).toHaveLength(1);
  });

  it('uses the chosen defaults for empty cells and reports bad rows without stopping the rest', async () => {
    const r = await imp({
      dryRun: false, defaults: { branch: 'KRM', prog: 'ROB', src: 'Website', cat: 'Hot' },
      rows: [
        { enq: '20/11/2026 19:14:32', row: 2, student: 'Good One', parent: 'P One', phone: '+971 55 1110001' },
        { enq: '20/11/2026 19:14:32', row: 3, student: '', parent: 'P Two', phone: '+971 55 1110002' },
        { enq: '20/11/2026 19:14:32', row: 4, student: 'Bad Phone', parent: 'P Three', phone: 'call me' },
        { enq: '20/11/2026 19:14:32', row: 5, student: 'Bad Branch', parent: 'P Four', phone: '+971 55 1110004', branch: 'Mars' },
        { enq: '20/11/2026 19:14:32', row: 6, student: 'Twin', parent: 'P Five', phone: '+971 55 1110001' },
        { enq: '20/11/2026 19:14:32', row: 7, student: 'Bad Date', parent: 'P Six', phone: '+971 55 1110007', dob: '31/02/2014' },
        { enq: '20/11/2026 19:14:32', row: 8, student: 'Wrong Course', parent: 'P Seven', phone: '+971 55 1110008', prog: 'Underwater Basket Weaving' },
      ],
    });
    const by = Object.fromEntries(r.body.results.map((x: any) => [x.row, x]));
    expect(by[2]).toMatchObject({ status: 'created' });
    expect(by[3].message).toMatch(/Student name is missing/);
    expect(by[4].message).toMatch(/Mobile .* not valid/);
    expect(by[5].message).toMatch(/Branch "Mars" not found/);
    expect(by[6].message).toMatch(/Same mobile as row 2/);
    expect(by[7].message).toMatch(/Date of birth/);
    expect(by[8].message).toMatch(/Programme .* not found/);
    const l = (await leadsNamed('Good One'))[0];
    expect(l).toMatchObject({ src: 'Website', cat: 'New', branch: 'KRM', prog: 'ROB' });
  });

  it('skips families already in the CRM unless asked to import them anyway', async () => {
    const existing = await doc(t, 'lead', 'LD-26-1001');
    const row = { row: 2, enq: '20/11/2026 19:09:12', student: 'Again', parent: 'Same Family', phone: existing.phone, branch: existing.branch, prog: existing.prog };
    const a = await imp({ rows: [row], dryRun: false });
    expect(a.body.results[0].status).toBe('duplicate');
    expect(await leadsNamed('Again')).toHaveLength(0);
    const b = await imp({ rows: [row], dryRun: false, allowDuplicates: true });
    expect(b.body.results[0].status).toBe('created');
  });

  it('respects permissions, branch access and the size limit', async () => {
    expect((await imp({ rows: rows(1) }, USERS.khalid)).status).toBe(403); // Management: view-only on leads
    const other = await imp({ rows: [{ ...rows(1)[0], branch: 'Sports City' }] }); // Hassan works at Al Karama
    expect(other.body.results[0].message).toMatch(/no access/);
    expect((await imp({ rows: rows(2001) })).status).toBe(413);
    expect((await imp({ rows: [] })).status).toBe(400);
  });

  it('needs a valid, past Received on date and time on every row', async () => {
    const base = { student: 'When Kid', parent: 'When Parent', branch: 'KRM', prog: 'ROB' };
    const r = await imp({
      dryRun: false,
      rows: [
        { ...base, row: 2, phone: '+971 55 1120001' },
        { ...base, row: 3, phone: '+971 55 1120002', enq: '31/11/2026 10:00:00' },
        { ...base, row: 4, phone: '+971 55 1120003', enq: 'yesterday' },
        { ...base, row: 5, phone: '+971 55 1120004', enq: '01/01/2099 10:00:00' },
      ],
    });
    const by = Object.fromEntries(r.body.results.map((x: any) => [x.row, x]));
    expect(by[2].message).toMatch(/Received on is missing/);
    expect(by[3].message).toMatch(/not a date and time/);
    expect(by[4].message).toMatch(/not a date and time/);
    expect(by[5].message).toMatch(/future/);
    expect(await leadsNamed('When Kid')).toHaveLength(0);
  });

  it('reads Received on in the branch time zone', () => {
    expect(parseReceived('20/11/2026 19:09:12')).toBe('2026-11-20T15:09:12.000Z');
    expect(parseReceived('20/11/2026 19:14')).toBe('2026-11-20T15:14:00.000Z');
    expect(parseReceived('2026-11-20 19:09:12')).toBe('2026-11-20T15:09:12.000Z');
    expect(parseReceived('20/11/2026 19:09:12', 'INR')).toBe('2026-11-20T13:39:12.000Z');
    expect(parseReceived('20/11/2026')).toBeNull();
    expect(parseReceived('20/11/2026 25:00:00')).toBeNull();
  });

  it('imports a sheet of 2000 rows', async () => {
    const r = await imp({ rows: rows(2000), dryRun: true });
    expect(r.status, r.text).toBe(200);
    expect(r.body.summary).toMatchObject({ total: 2000, ready: 2000, errors: 0 });
  }, 60000);

  it('tidies up Indian mobiles and numbers in scientific notation', async () => {
    expect(importPhone('7.769986046E9')).toBe('+91 7769986046');
    expect(importPhone('9.87654321E9')).toBe('+91 9876543210'); // trailing zero dropped by the export
    expect(importPhone('7.77E+09')).toBe('7.77E+09'); // cut off – refused below
    expect(importPhone(9860123456)).toBe('+91 9860123456');
    expect(importPhone('919860123456')).toBe('+91 9860123456');
    expect(importPhone('09860123456')).toBe('+91 9860123456');
    expect(importPhone('+91 98601 23456')).toBe('+91 98601 23456');
    expect(importPhone('+971 55 1234567')).toBe('+971 55 1234567');
    expect(importPhone('551234567')).toBe('551234567');
    const r = await imp({
      dryRun: false,
      rows: [
        { row: 2, enq: '20/11/2026 19:09:12', student: 'Sci Kid', parent: 'Sci Parent', phone: '7.769986046E9', branch: 'KRM', prog: 'ROB' },
        { row: 3, enq: '20/11/2026 19:09:12', student: 'Cut Kid', parent: 'Cut Parent', phone: '7.77E+09', branch: 'KRM', prog: 'ROB' },
      ],
    });
    expect(r.body.results[0]).toMatchObject({ status: 'created', phone: '+91 7769986046' });
    expect(r.body.results[1].message).toMatch(/Mobile "7.77E\+09" is not valid/);
    expect((await leadsNamed('Sci Kid'))[0].phone).toBe('+91 7769986046');
  });

  it('imports leads without a programme and still assigns them by branch', async () => {
    const r = await imp({
      dryRun: false,
      rows: [{ row: 2, enq: '20/11/2026 19:09:12', student: 'NoProg Kid', parent: 'NoProg Parent', phone: '+971 55 1130001', branch: 'KRM' }],
    });
    expect(r.body.results[0], JSON.stringify(r.body.results[0])).toMatchObject({ status: 'created', prog: '—' });
    const l = (await leadsNamed('NoProg Kid'))[0];
    expect(l.prog).toBe('');
    expect(l.cslr).toBeTruthy();
    expect(l.events.some((e: any) => /No programme yet/.test(e.text))).toBe(true);
  });

  it('keeps the category from the sheet (empty = New) and refuses unknown ones', async () => {
    const base = (row: number, cat: string) => ({ row, enq: '20/11/2026 19:09:12', student: `Cat Kid ${row}`, parent: `Cat Parent ${row}`, phone: `+971 55 11400${row}0`, branch: 'KRM', prog: 'ROB', cat });
    const r = await imp({ dryRun: false, rows: [base(2, 'Hot'), base(3, 'warm'), base(4, 'COLD'), base(5, ''), base(6, 'Not Interested'), base(7, 'Lukewarm'), base(8, 'No response')] });
    const by = Object.fromEntries(r.body.results.map((x: any) => [x.row, x]));
    expect(by[7].message).toMatch(/Category "Lukewarm" is not valid/);
    const cat = async (row: number) => (await leadsNamed(`Cat Kid ${row}`))[0];
    expect((await cat(2)).cat).toBe('Hot');
    expect((await cat(3)).cat).toBe('Warm');
    expect((await cat(4)).cat).toBe('Cold');
    expect((await cat(5)).cat).toBe('New');
    expect(await cat(6)).toMatchObject({ cat: 'Lost Lead', status: 'Lost', lostReason: 'Imported as lost lead' });
    expect(await cat(8)).toMatchObject({ cat: 'No Response', status: 'Open', noResp: 1, origCat: 'New' });
    // a lost lead gets no first-call task
    const tasks = await t.sql<any>("SELECT data FROM docs WHERE type='task' AND json_extract(data,'$.lead')=?", (await cat(6)).id);
    expect(tasks).toHaveLength(0);
  });

  it('reads the usual date formats', () => {
    expect(parseDay('2014-05-31')).toBe('2014-05-31');
    expect(parseDay('31/05/2014')).toBe('2014-05-31');
    expect(parseDay('1.6.2015')).toBe('2015-06-01');
    expect(parseDay('31/02/2014')).toBeNull();
    expect(parseDay('May 2014')).toBeNull();
  });
});
