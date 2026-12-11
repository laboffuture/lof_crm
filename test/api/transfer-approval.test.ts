// Settings → Approval Workflows → "Branch transfer": switched off, a transfer happens straight away (no request);
// switched on, the branch only changes through an approved request.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => { t = await setup(); });
const setApproval = async (req: boolean) => {
  const cfg = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='cfg'"))[0].data);
  const w = cfg.wf.find((x: any) => x.t.startsWith('Branch'));
  expect(w).toBeTruthy();
  w.req = req;
  await t.sql("UPDATE settings SET data=? WHERE key='cfg'", JSON.stringify(cfg));
};
const rows = async (sql: string, ...args: unknown[]) => (await t.sql<any>(sql, ...args)).map((r) => JSON.parse(r.data));
// What the lead page sends for a transfer: lead moved and re-routed, its opportunities and pending follow-ups with it
const transfer = async (to: string, cslr: string) => {
  const l = (await rows("SELECT data FROM docs WHERE type='lead' AND branch='KRM' AND is_test=0 AND status='Open' AND json_extract(data,'$.cslr')='S01' LIMIT 1"))[0];
  const opps = await rows("SELECT data FROM docs WHERE type='opp' AND ref1=?", l.id);
  const tasks = await rows("SELECT data FROM docs WHERE type='task' AND ref1=? AND status='Pending'", l.id);
  const changes = [
    { coll: 'leads', id: l.id, op: 'upsert', base: l, doc: { ...l, branch: to, cslr, assign: [...(l.assign || []), { at: new Date().toISOString(), from: 'S01', to: cslr, by: 'Priya', how: 'Auto (after transfer)', reason: 'Re-routed after branch transfer' }] } },
    ...opps.map((o) => ({ coll: 'opps', id: o.id, op: 'upsert', base: o, doc: { ...o, branch: to, cslr } })),
    ...tasks.map((x) => ({ coll: 'tasks', id: x.id, op: 'upsert', base: x, doc: { ...x, cslr } })),
  ];
  const r = await t.call('PUT', '/api/v1/sync', { token: await t.login(USERS.priya), body: { changes, settings: [] } });
  return { r, l, opps };
};

describe('branch transfer approval switch', () => {
  it('moves the lead straight away when the switch is off', async () => {
    await setApproval(false);
    const { r, l, opps } = await transfer('SPC', 'S03');
    expect(r.body.rejected || []).toEqual([]);
    const after = await doc(t, 'lead', l.id);
    expect(after.branch).toBe('SPC');
    expect(after.cslr).toBe('S03');
    for (const o of opps) expect((await doc(t, 'opp', o.id)).branch).toBe('SPC');
  });

  it('needs an approved request while the switch is on', async () => {
    await setApproval(true);
    const { r, l } = await transfer('SPC', 'S03');
    expect((r.body.rejected || []).map((x: any) => x.reason).join(' ')).toMatch(/approved branch transfer|branch access|needs approval/);
    expect((await doc(t, 'lead', l.id)).branch).toBe('KRM');
  });

  it('only allows operating branches for a direct transfer', async () => {
    await setApproval(false);
    await t.sql("UPDATE docs SET data=json_set(data,'$.status','Planned') WHERE type='branch' AND id='SPC'");
    const { r, l } = await transfer('SPC', 'S03');
    expect((r.body.rejected || []).length).toBeGreaterThan(0);
    expect((await doc(t, 'lead', l.id)).branch).toBe('KRM');
  });

  it('gives the lead to the counsellor who transfers it when the new branch is also theirs', async () => {
    await setApproval(false);
    await t.sql("UPDATE docs SET data=json_set(data,'$.extra',json(?)) WHERE type='staff' AND id='S01'", '["SPC"]');
    const l = (await rows("SELECT data FROM docs WHERE type='lead' AND branch='KRM' AND is_test=0 AND status='Open' AND json_extract(data,'$.cslr')='S02' LIMIT 1"))[0];
    const r = await t.call('PUT', '/api/v1/sync', { token: await t.login(USERS.priya), body: { changes: [
      { coll: 'leads', id: l.id, op: 'upsert', base: l, doc: { ...l, branch: 'SPC', cslr: 'S01', assign: [...(l.assign || []), { at: new Date().toISOString(), from: 'S02', to: 'S01', by: 'Priya Nair', how: 'Transfer to own branch', reason: 'Priya Nair also covers Sports City' }] } },
    ], settings: [] } });
    expect(r.body.rejected || []).toEqual([]);
    const after = await doc(t, 'lead', l.id);
    expect(after.branch).toBe('SPC');
    expect(after.cslr).toBe('S01');
  });
});
