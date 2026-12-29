// Accounts view – collections due: every instalment still to be paid, due today (with the overdue ones) or up to
// the end of next month, with the child, programme, instalment number, next instalment date, total fee and paid.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, type TestCtx } from '../helpers/app';

let t: TestCtx;
const ACCOUNTS = USERS.khalid; // made an Accounts user in each test
const IST = 330;
const day = (offsetDays: number) => new Date(Date.now() + IST * 6e4 + offsetDays * 864e5).toISOString().slice(0, 10); // India branch day
const get = async (path: string, email = ACCOUNTS) => t.call('GET', path, { token: await t.login(email) });

async function enrol(id: string, paid: number, sched: { due: string; amt: number }[], extra: any = {}) {
  const total = sched.reduce((a, s) => a + s.amt, 0);
  const e = {
    id,
    stu: 'STU-DUE-' + id,
    branch: 'BLR',
    status: 'Active',
    cur: 'INR',
    prog: 'P-DUE',
    date: sched[0].due,
    total,
    paid,
    sched: sched.map((s, i) => ({ n: i + 1, due: s.due, pct: Math.round((s.amt / total) * 100), amt: s.amt })),
    ...extra,
  };
  await t.sql(
    "INSERT INTO docs (type,id,branch,status,owner,ref1,ref2,at,data,updated_by) VALUES ('enrollment',?,?,?,NULL,?,NULL,?,?,'test')",
    id,
    e.branch,
    e.status,
    e.stu,
    e.date,
    JSON.stringify(e),
  );
  const s = {
    id: e.stu,
    first: 'Child',
    last: id,
    branch: 'BLR',
    status: 'Active',
    parents: [{ name: 'Parent ' + id, mobile: '+91 90000 00000' }],
  };
  await t.sql(
    "INSERT INTO docs (type,id,branch,status,owner,ref1,ref2,at,data,updated_by) VALUES ('student',?,?,?,NULL,NULL,NULL,?,?,'test')",
    s.id,
    'BLR',
    'Active',
    e.date,
    JSON.stringify(s),
  );
}
const mine = (rows: any[], id: string) => rows.filter((r) => r.enrolment === id);

beforeEach(async () => {
  t = await setup();
  await t.sql(
    "UPDATE docs SET data=json_set(data,'$.role','Accounts'), owner='Accounts' WHERE type='staff' AND id='S11'",
  );
});

describe('Accounts – collections due', () => {
  it('today: the instalment due today with its number, next date, total fee and paid till date', async () => {
    await enrol('EN-DUE-1', 12000, [
      { due: day(-40), amt: 12000 },
      { due: day(0), amt: 9000 },
      { due: day(20), amt: 9000 },
    ]);
    const r = await get('/api/v1/accounts/dues');
    expect(r.status, r.text).toBe(200);
    const rows = mine(r.body.rows, 'EN-DUE-1');
    expect(rows).toHaveLength(1); // the paid one and the future one are not due today
    expect(rows[0]).toMatchObject({
      student: 'Child EN-DUE-1',
      parent: 'Parent EN-DUE-1',
      n: 2,
      of: 3,
      toPay: 9000,
      due: day(0),
      next: day(20),
      totalFee: 30000,
      paid: 12000,
      status: 'Due today',
      dueNow: true,
      overdue: false,
      cur: 'INR',
    });
  });

  it('up to the end of next month: later instalments too; never further than that', async () => {
    await enrol('EN-DUE-2', 12000, [
      { due: day(-40), amt: 12000 },
      { due: day(0), amt: 9000 },
      { due: day(20), amt: 9000 },
    ]);
    const all = await get('/api/v1/accounts/dues?to=2099-12-31');
    expect(all.body.to).toBe(all.body.limit); // clamped to the end of next month
    expect(all.body.limit >= day(28)).toBe(true);
    const rows = mine(all.body.rows, 'EN-DUE-2');
    expect(rows.map((x: any) => x.n)).toEqual([2, 3]);
    expect(rows[1]).toMatchObject({ status: 'Upcoming', next: '', dueNow: false });
  });

  it('a part-paid instalment shows only what is still open; overdue ones are always listed', async () => {
    await enrol('EN-DUE-3', 15000, [
      { due: day(-40), amt: 12000 },
      { due: day(0), amt: 9000 },
      { due: day(25), amt: 9000 },
    ]);
    await enrol('EN-DUE-4', 0, [
      { due: day(-30), amt: 5000 },
      { due: day(30), amt: 5000 },
    ]);
    const rows = (await get('/api/v1/accounts/dues')).body.rows;
    expect(mine(rows, 'EN-DUE-3')[0]).toMatchObject({
      n: 2,
      toPay: 6000,
      paid: 15000,
      status: 'Due today (part paid)',
    });
    expect(mine(rows, 'EN-DUE-4')[0]).toMatchObject({
      n: 1,
      toPay: 5000,
      overdue: true,
      dueNow: true,
      status: 'Overdue',
    });
  });

  it('leaves out withdrawn, test and sandbox enrolments, and follows the branch filter', async () => {
    await enrol('EN-DUE-5', 0, [{ due: day(0), amt: 1000 }], { status: 'Withdrawn' });
    await enrol('EN-DUE-6', 0, [{ due: day(0), amt: 1000 }], { sandboxSource: 'EN-DUE-1' });
    await enrol('EN-DUE-7', 0, [{ due: day(0), amt: 1000 }]);
    await t.sql("UPDATE docs SET is_test=1 WHERE type='enrollment' AND id='EN-DUE-7'");
    await enrol('EN-DUE-8', 0, [{ due: day(0), amt: 1000 }]);
    const ids = (await get('/api/v1/accounts/dues')).body.rows.map((x: any) => x.enrolment);
    expect(ids).toContain('EN-DUE-8');
    for (const x of ['EN-DUE-5', 'EN-DUE-6', 'EN-DUE-7']) expect(ids).not.toContain(x);
    const other = (await t.sql<any>("SELECT id FROM docs WHERE type='branch' AND id<>'BLR' LIMIT 1"))[0].id;
    const r = await get('/api/v1/accounts/dues?branch=' + other);
    expect(r.status, r.text).toBe(200);
    expect(r.body.rows.every((x: any) => x.branch === other)).toBe(true);
  });

  it('is not for counsellors', async () => {
    const r = await get('/api/v1/accounts/dues', USERS.priya);
    expect(r.status).toBe(403);
  });
});
