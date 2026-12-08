// Only a System Administrator deletes programmes and fees; a programme still used by leads, opportunities or
// enrolments cannot be deleted (it is deactivated and taken off every branch instead).
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});
const sync = async (email: string, changes: any[]) =>
  t.call('PUT', '/api/v1/sync', { token: await t.login(email), body: { changes } });
const anyFee = async () => JSON.parse((await t.sql<any>("SELECT data FROM docs WHERE type='fee' LIMIT 1"))[0].data);

describe('deleting programmes and fees', () => {
  it('lets the System Administrator delete a fee', async () => {
    const f = await anyFee();
    const r = await sync(USERS.admin, [{ coll: 'fees', id: f.id, op: 'delete' }]);
    expect(r.status, r.text).toBe(200);
    expect(await doc(t, 'fee', f.id)).toBeFalsy();
  });

  it('refuses other roles', async () => {
    const f = await anyFee();
    for (const who of [USERS.hassan, USERS.khalid, USERS.nadia]) {
      const r = await sync(who, [{ coll: 'fees', id: f.id, op: 'delete' }]);
      expect(r.status).toBe(409);
    }
    expect(await doc(t, 'fee', f.id)).toBeTruthy();
  });

  it('refuses to delete a programme that leads still use', async () => {
    const r = await sync(USERS.admin, [{ coll: 'programs', id: 'ROB', op: 'delete' }]);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/can only be deactivated/);
    expect(await doc(t, 'program', 'ROB')).toBeTruthy();
  });

  it('deletes an unused programme', async () => {
    const rob = await doc(t, 'program', 'ROB');
    const add = await sync(USERS.admin, [
      {
        coll: 'programs',
        id: 'TMP',
        op: 'upsert',
        doc: { ...rob, id: 'TMP', code: 'TMP-1', name: 'Temporary', branches: [] },
      },
    ]);
    expect(add.status, add.text).toBe(200);
    const r = await sync(USERS.admin, [{ coll: 'programs', id: 'TMP', op: 'delete' }]);
    expect(r.status, r.text).toBe(200);
    expect(await doc(t, 'program', 'TMP')).toBeFalsy();
  });
});
