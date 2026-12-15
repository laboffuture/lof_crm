// A counsellor can cover more than one branch: Settings → Staff & Users → Branches.
// Only the System Administrator can set it; it widens the counsellor's branch access and lead routing.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});
const saveStaff = async (email: string, s: any, base: any) =>
  t.call('PUT', '/api/v1/sync', {
    token: await t.login(email),
    body: { changes: [{ coll: 'staff', id: s.id, op: 'upsert', base, doc: s }], settings: [] },
  });
const lead = (branch: string, prog: string, n: number) => ({
  student: `Multi Kid ${n}`,
  parent: `Multi Parent ${n}`,
  phone: `+971 55 77700${n}0`,
  branch,
  prog,
  src: 'Manual',
});

describe('counsellor additional branches', () => {
  it('lets the System Administrator add a branch; the counsellor then works in it and gets its leads', async () => {
    const priya = await doc(t, 'staff', 'S01');
    expect(priya.branch).toBe('KRM');
    // before: Sports City is outside Priya's access
    expect(
      (
        await t.call('POST', '/api/v1/leads', {
          token: await t.login(USERS.priya),
          body: lead('SPC', priya.programs[0], 1),
        })
      ).status,
    ).toBe(403);

    const r = await saveStaff(USERS.admin, { ...priya, extra: ['SPC', 'KRM', 'SPC'] }, priya);
    expect(r.status).toBe(200);
    expect(r.body.rejected || []).toEqual([]);
    expect((await doc(t, 'staff', 'S01')).extra).toEqual(['SPC']); // home branch and repeats dropped

    // after: she can create a Sports City lead
    expect(
      (
        await t.call('POST', '/api/v1/leads', {
          token: await t.login(USERS.priya),
          body: lead('SPC', priya.programs[0], 2),
        })
      ).status,
    ).toBe(201);

    // routing: with the Sports City counsellors unavailable, a new Sports City lead goes to Priya
    await t.sql(
      "UPDATE docs SET status='Inactive', data=json_set(data,'$.status','Inactive') WHERE type='staff' AND id IN ('S03','S04')",
    );
    await t.sql("UPDATE docs SET data=json_set(data,'$.max',999) WHERE type='staff' AND id='S01'"); // workload limit out of the way
    const made = await t.call('POST', '/api/v1/leads', {
      token: await t.login(USERS.admin),
      body: lead('SPC', priya.programs[0], 3),
    });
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
    expect(bad.body.rejected?.[0]?.reason).toMatch(/Unknown branch/);
    const hassan = await doc(t, 'staff', 'S07');
    await saveStaff(USERS.admin, { ...hassan, extra: ['SPC'] }, hassan);
    expect((await doc(t, 'staff', 'S07')).extra).toBeUndefined();
  });

  it('keeps the counsellor on an approved branch transfer when they also cover the new branch', async () => {
    await t.sql("UPDATE docs SET data=json_set(data,'$.extra',json(?)) WHERE type='staff' AND id='S01'", '["SPC"]');
    const l = (
      await t.sql<any>(
        "SELECT data FROM docs WHERE type='lead' AND branch='KRM' AND is_test=0 AND status='Open' AND json_extract(data,'$.cslr')='S01' LIMIT 1",
      )
    ).map((r) => JSON.parse(r.data))[0];
    const sync = async (email: string, changes: any[]) =>
      t.call('PUT', '/api/v1/sync', { token: await t.login(email), body: { changes, settings: [] } });
    const req = {
      id: 'AP-26-0901',
      type: 'Branch Transfer',
      status: 'Pending',
      payload: { lead: l.id, from: 'KRM', to: 'SPC' },
      reason: 'Closer to home',
    };
    const asked = await sync(USERS.priya, [{ coll: 'approvals', id: req.id, op: 'upsert', doc: req }]);
    expect(asked.body.rejected || []).toEqual([]);
    const a = await doc(t, 'approval', req.id);
    const moved = {
      ...l,
      branch: 'SPC',
      events: [
        ...(l.events || []),
        { at: new Date().toISOString(), k: 'sys', t: 'Stays with Priya Nair, who also covers Sports City' },
      ],
    };
    const r = await sync(USERS.nadia, [
      {
        coll: 'approvals',
        id: a.id,
        op: 'upsert',
        base: a,
        doc: { ...a, status: 'Approved', decision: { remarks: 'ok' } },
      },
      { coll: 'leads', id: l.id, op: 'upsert', base: l, doc: moved },
    ]);
    expect(r.body.rejected || []).toEqual([]);
    const after = await doc(t, 'lead', l.id);
    expect(after.branch).toBe('SPC');
    expect(after.cslr).toBe('S01');
  });

  it('lets a counsellor move their own lead between their own branches without approval, and keep it', async () => {
    await t.sql("UPDATE docs SET data=json_set(data,'$.extra',json(?)) WHERE type='staff' AND id='S01'", '["SPC"]');
    const sync = async (changes: any[]) =>
      t.call('PUT', '/api/v1/sync', { token: await t.login(USERS.priya), body: { changes, settings: [] } });
    const own = (
      await t.sql<any>(
        "SELECT data FROM docs WHERE type='lead' AND branch='KRM' AND is_test=0 AND status='Open' AND json_extract(data,'$.cslr')='S01'",
      )
    ).map((r) => JSON.parse(r.data));
    const l = own[0];
    const opps = (await t.sql<any>("SELECT data FROM docs WHERE type='opp' AND ref1=?", l.id)).map((r) =>
      JSON.parse(r.data),
    );
    const r = await sync([
      { coll: 'leads', id: l.id, op: 'upsert', base: l, doc: { ...l, branch: 'SPC' } },
      ...opps.map((o) => ({ coll: 'opps', id: o.id, op: 'upsert', base: o, doc: { ...o, branch: 'SPC' } })),
    ]);
    expect(r.body.rejected || []).toEqual([]);
    const after = await doc(t, 'lead', l.id);
    expect(after.branch).toBe('SPC');
    expect(after.cslr).toBe('S01');
    for (const o of opps) expect((await doc(t, 'opp', o.id)).branch).toBe('SPC');

    // a branch she does not cover still needs an approved transfer
    const other = own[1];
    const r2 = await sync([
      { coll: 'leads', id: other.id, op: 'upsert', base: other, doc: { ...other, branch: 'AUH' } },
    ]);
    expect(r2.body.rejected?.[0]?.reason).toMatch(/outside your branch access|approved branch transfer/);
    expect((await doc(t, 'lead', other.id)).branch).toBe('KRM');
  });

  it("does not let a counsellor move a colleague's lead without approval", async () => {
    await t.sql("UPDATE docs SET data=json_set(data,'$.extra',json(?)) WHERE type='staff' AND id='S01'", '["SPC"]');
    const omars = (
      await t.sql<any>(
        "SELECT data FROM docs WHERE type='lead' AND branch='KRM' AND is_test=0 AND status='Open' AND json_extract(data,'$.cslr')='S02' LIMIT 1",
      )
    ).map((r) => JSON.parse(r.data))[0];
    const r = await t.call('PUT', '/api/v1/sync', {
      token: await t.login(USERS.priya),
      body: {
        changes: [{ coll: 'leads', id: omars.id, op: 'upsert', base: omars, doc: { ...omars, branch: 'SPC' } }],
        settings: [],
      },
    });
    expect(r.body.rejected?.[0]?.reason).toMatch(/approved branch transfer/);
    expect((await doc(t, 'lead', omars.id)).branch).toBe('KRM');
  });

  describe('works the same in every ticked branch', () => {
    const nameOf = async (id: string) => (await doc(t, 'branch', id)).name;
    const admin = async (path: string, body: any) =>
      t.call('POST', '/api/v1' + path, { token: await t.login(USERS.admin), body });
    beforeEach(async () => {
      await t.sql("UPDATE docs SET data=json_set(data,'$.extra',json(?)) WHERE type='staff' AND id='S01'", '["SPC"]');
    });

    it('export, change the Branch in Excel, upload again: the counsellor keeps the lead', async () => {
      const [l] = await t.sql<any>(
        "SELECT id FROM docs WHERE type='lead' AND branch='KRM' AND is_test=0 AND status='Open' AND json_extract(data,'$.cslr')='S01' LIMIT 1",
      );
      const row = {
        ...(await admin('/leads/export', { ids: [l.id] })).body.rows[0],
        row: 2,
        branch: await nameOf('SPC'),
        prog: '-',
      };
      const r = await admin('/leads/bulk-update', { rows: [row], dryRun: false });
      expect(r.body.summary.updated, JSON.stringify(r.body.results)).toBe(1);
      expect(await doc(t, 'lead', l.id)).toMatchObject({ branch: 'SPC', cslr: 'S01' });

      // a branch that is not ticked is still refused
      const other = {
        ...(await admin('/leads/export', { ids: [l.id] })).body.rows[0],
        row: 2,
        branch: await nameOf('AUH'),
      };
      expect((await admin('/leads/bulk-update', { rows: [other], dryRun: true })).body.results[0].message).toMatch(
        /does not work at/,
      );
    });

    it('new leads from the import sheet and the API accept the counsellor in either branch', async () => {
      const priya = await doc(t, 'staff', 'S01');
      const prog = (await doc(t, 'branch', 'SPC')).programs.find((p: string) => priya.programs.includes(p));
      const sheet = {
        row: 2,
        student: 'Sheet Kid',
        parent: 'Sheet Parent',
        phone: '+971 55 7770991',
        branch: await nameOf('SPC'),
        prog,
        src: 'Walk-in',
        enq: '20/11/2026 19:09:12',
        cslr: priya.name,
      };
      const r = await admin('/leads/import', { rows: [sheet], dryRun: true });
      expect(r.body.results[0].status, JSON.stringify(r.body)).toBe('ready');
      const made = await admin('/leads', { ...lead('SPC', prog, 9), cslr: 'S01' });
      expect(made.status, made.text).toBe(201);
      expect(made.body.assignedTo).toBe('S01');
    });

    it('unticking a branch removes the access, whichever branch it was', async () => {
      await t.sql("UPDATE settings SET data=? WHERE key='scope'", JSON.stringify({ S01: ['KRM'] }));
      const priya = await doc(t, 'staff', 'S01');
      const r = await saveStaff(USERS.admin, { ...priya, branch: 'SPC', extra: [] }, priya);
      expect(r.body.rejected || []).toEqual([]);
      const boot = await t.call('GET', '/api/v1/bootstrap', { token: await t.login(USERS.priya) });
      expect(boot.body.me.scope).toEqual(['SPC']);
    });

    it('follows a branch whose Short ID changes', async () => {
      const { renameBranch } = await import('../../src/domain/branch-rename');
      const { Repo } = await import('../../src/lib/db');
      await renameBranch(new Repo(t.env.DB, 'test'), 'SPC', 'SPX');
      expect((await doc(t, 'staff', 'S01')).extra).toEqual(['SPX']);
    });
  });
});
