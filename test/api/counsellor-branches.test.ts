// A counsellor can cover more than one branch: Settings → Staff & Users → Additional branches.
// Only the System Administrator can set it; it widens the counsellor's branch access and lead routing.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => { t = await setup(); });
const saveStaff = async (email: string, s: any, base: any) =>
  t.call('PUT', '/api/v1/sync', { token: await t.login(email), body: { changes: [{ coll: 'staff', id: s.id, op: 'upsert', base, doc: s }], settings: [] } });
const lead = (branch: string, prog: string, n: number) =>
  ({ student: `Multi Kid ${n}`, parent: `Multi Parent ${n}`, phone: `+971 55 77700${n}0`, branch, prog, src: 'Manual' });

describe('counsellor additional branches', () => {
  it('lets the System Administrator add a branch; the counsellor then works in it and gets its leads', async () => {
    const priya = await doc(t, 'staff', 'S01');
    expect(priya.branch).toBe('KRM');
    // before: Sports City is outside Priya's access
    expect((await t.call('POST', '/api/v1/leads', { token: await t.login(USERS.priya), body: lead('SPC', priya.programs[0], 1) })).status).toBe(403);

    const r = await saveStaff(USERS.admin, { ...priya, extra: ['SPC', 'KRM', 'SPC'] }, priya);
    expect(r.status).toBe(200);
    expect(r.body.rejected || []).toEqual([]);
    expect((await doc(t, 'staff', 'S01')).extra).toEqual(['SPC']); // home branch and repeats dropped

    // after: she can create a Sports City lead
    expect((await t.call('POST', '/api/v1/leads', { token: await t.login(USERS.priya), body: lead('SPC', priya.programs[0], 2) })).status).toBe(201);

    // routing: with the Sports City counsellors unavailable, a new Sports City lead goes to Priya
    await t.sql("UPDATE docs SET status='Inactive', data=json_set(data,'$.status','Inactive') WHERE type='staff' AND id IN ('S03','S04')");
    await t.sql("UPDATE docs SET data=json_set(data,'$.max',999) WHERE type='staff' AND id='S01'"); // workload limit out of the way
    const made = await t.call('POST', '/api/v1/leads', { token: await t.login(USERS.admin), body: lead('SPC', priya.programs[0], 3) });
    expect(made.status).toBe(201);
    expect(made.body.assignedTo).toBe('S01');
  });

  it('refuses the change from anyone but the System Administrator', async () => {
    const priya = await doc(t, 'staff', 'S01');
    const cfg = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='perms'"))[0].data);
    cfg.configuration = { ...(cfg.configuration || {}), Management: 'VCE' };
    await t.sql("UPDATE settings SET data=? WHERE key='perms'", JSON.stringify(cfg));
    const r = await saveStaff(USERS.khalid, { ...priya, extra: ['SPC'] }, priya);
    expect(r.body.rejected?.[0]?.reason).toMatch(/Only the System Administrator/);
    expect((await doc(t, 'staff', 'S01')).extra).toBeUndefined();
  });

  it('rejects unknown branches and keeps additional branches for counsellors only', async () => {
    const priya = await doc(t, 'staff', 'S01');
    const bad = await saveStaff(USERS.admin, { ...priya, extra: ['NOPE'] }, priya);
    expect(bad.body.rejected?.[0]?.reason).toMatch(/Unknown additional branch/);
    const hassan = await doc(t, 'staff', 'S07');
    await saveStaff(USERS.admin, { ...hassan, extra: ['SPC'] }, hassan);
    expect((await doc(t, 'staff', 'S07')).extra).toBeUndefined();
  });
});
