// Settings → Approval Workflows → "Counsellor reassignment (Counsellor-initiated)":
// switched on, a counsellor's reassignment needs an approved request; switched off, a counsellor moves
// their own lead directly. Other people's leads always need a request.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => { t = await setup(); });
const sync = async (email: string, changes: any[]) => t.call('PUT', '/api/v1/sync', { token: await t.login(email), body: { changes, settings: [] } });
const openLeadOf = async (cslr: string) =>
  (await t.sql<any>("SELECT data FROM docs WHERE type='lead' AND branch='KRM' AND is_test=0 AND json_extract(data,'$.cslr')=? AND status='Open' LIMIT 1", cslr)).map((r) => JSON.parse(r.data))[0];
const setApproval = async (req: boolean) => {
  const cfg = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='cfg'"))[0].data);
  const w = cfg.wf.find((x: any) => x.t.startsWith('Counsellor reassignment (Counsellor'));
  expect(w).toBeTruthy();
  w.req = req;
  await t.sql("UPDATE settings SET data=? WHERE key='cfg'", JSON.stringify(cfg));
};
const move = (lead: any, to: string) =>
  sync(USERS.priya, [{ coll: 'leads', id: lead.id, op: 'upsert', base: lead, doc: { ...lead, cslr: to, assign: [...(lead.assign || []), { at: new Date().toISOString(), from: lead.cslr, to, by: 'Priya', how: 'Manual', reason: 'test' }] } }]);

describe('counsellor reassignment approval switch', () => {
  it('needs approval while the workflow is switched on', async () => {
    await setApproval(true);
    const own = await openLeadOf('S01');
    const r = await move(own, 'S02');
    expect(r.body.rejected?.[0]?.reason).toMatch(/needs approval/);
    expect((await doc(t, 'lead', own.id)).cslr).toBe('S01');
  });

  it('lets a counsellor move their own lead directly when switched off', async () => {
    await setApproval(false);
    const own = await openLeadOf('S01');
    const r = await move(own, 'S02');
    expect(r.status).toBe(200);
    expect(r.body.rejected || []).toEqual([]);
    expect((await doc(t, 'lead', own.id)).cslr).toBe('S02');
  });

  it("still needs approval for a colleague's lead when switched off", async () => {
    await setApproval(false);
    const omars = await openLeadOf('S02');
    const r = await move(omars, 'S01');
    expect(r.body.rejected?.[0]?.reason).toMatch(/needs approval/);
    expect((await doc(t, 'lead', omars.id)).cslr).toBe('S02');
  });

  it('lets the System Administrator reassign directly, whatever the permission table says', async () => {
    const perms = JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='perms'"))[0].data);
    perms.reassignment['System Administrator'] = 'V'; // view only in the table
    await t.sql("UPDATE settings SET data=? WHERE key='perms'", JSON.stringify(perms));
    const lead = await openLeadOf('S01');
    const r = await t.call('PUT', '/api/v1/sync', { token: await t.login(USERS.admin), body: { changes: [{ coll: 'leads', id: lead.id, op: 'upsert', base: lead, doc: { ...lead, cslr: 'S02', assign: [...(lead.assign || []), { at: new Date().toISOString(), from: 'S01', to: 'S02', by: 'Admin', how: 'Manual', reason: 'test' }] } }], settings: [] } });
    expect(r.body.rejected || []).toEqual([]);
    expect((await doc(t, 'lead', lead.id)).cslr).toBe('S02');
  });
});
