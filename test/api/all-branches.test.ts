// Staff & Users → Branches → "All branches": any role can be given every branch (by the System Administrator); the
// user then sees and works with the data of every branch, also of branches added later.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});
const sync = async (email: string, changes: any[]) =>
  t.call('PUT', '/api/v1/sync', { token: await t.login(email), body: { changes, settings: [] } });
const saveStaff = (email: string, s: any, base: any) => sync(email, [{ coll: 'staff', id: s.id, op: 'upsert', base, doc: s }]);
const scopeOf = async (email: string) => {
  const r = await t.call('GET', '/api/v1/auth/me', { token: await t.login(email) });
  return (r.body.user || r.body).scope as string[];
};
const allIds = async () =>
  (await t.sql<any>("SELECT id FROM docs WHERE type='branch' AND COALESCE(json_extract(data,'$.archived'),0)=0")).map((x) => x.id).sort();

describe('All branches', () => {
  it('gives a one-branch role (Reception) every branch, and its data', async () => {
    const layla = await doc(t, 'staff', 'S10');
    expect((await scopeOf(USERS.layla)).sort()).not.toEqual(await allIds());
    const r = await saveStaff(USERS.admin, { ...layla, allBranches: true }, layla);
    expect(r.status, r.text).toBe(200);
    expect(r.body.rejected || []).toEqual([]);
    const saved = await doc(t, 'staff', 'S10');
    expect(saved.allBranches).toBe(true);
    expect([saved.branch, ...saved.extra].sort()).toEqual(await allIds());
    expect((await scopeOf(USERS.layla)).sort()).toEqual(await allIds());
    // the data of the other branches comes with it
    const b = await t.call('GET', '/api/v1/bootstrap', { token: await t.login(USERS.layla) });
    const branchesWithLeads = new Set(b.body.data.leads.map((l: any) => l.branch));
    expect(branchesWithLeads.size).toBeGreaterThan(1);
  });

  it('a branch added later is included automatically', async () => {
    const layla = await doc(t, 'staff', 'S10');
    await saveStaff(USERS.admin, { ...layla, allBranches: true }, layla);
    const kar = await doc(t, 'branch', 'KRM');
    const nb = { ...kar, id: 'NEWB', name: 'New Branch', code: 'LOF-NEWB', gstin: '', pan: '', cgst: null, sgst: null };
    delete nb.archived;
    const r = await sync(USERS.admin, [{ coll: 'branches', id: 'NEWB', op: 'upsert', doc: nb }]);
    expect(r.status, r.text).toBe(200);
    expect(r.body.rejected || []).toEqual([]);
    expect((await doc(t, 'staff', 'S10')).extra).toContain('NEWB');
    expect(await scopeOf(USERS.layla)).toContain('NEWB');
  });

  it('switched off again: back to the one branch', async () => {
    const layla = await doc(t, 'staff', 'S10');
    await saveStaff(USERS.admin, { ...layla, allBranches: true }, layla);
    const on = await doc(t, 'staff', 'S10');
    await saveStaff(USERS.admin, { ...on, allBranches: false, extra: [] }, on);
    const off = await doc(t, 'staff', 'S10');
    expect(off.allBranches).toBeUndefined();
    expect(off.extra).toBeUndefined();
  });

  it('only the System Administrator can give it', async () => {
    const layla = await doc(t, 'staff', 'S10');
    const r = await saveStaff(USERS.hassan, { ...layla, allBranches: true }, layla);
    expect(JSON.stringify(r.body)).toMatch(/Only the System Administrator can give a user all branches|cannot/);
    expect((await doc(t, 'staff', 'S10')).allBranches).toBeUndefined();
  });
});
