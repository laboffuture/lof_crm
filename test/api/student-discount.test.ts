// Exceptional discount for an existing student's next enrolment (no opportunity), e.g. moving to a bigger programme:
// requested from the enrolment form, approved by Management, then used once for exactly that enrolment.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';
import { calcFee } from '../../src/domain/core';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });
const sync = async (email: string, changes: any[]) =>
  t.call('PUT', '/api/v1/sync', { token: await t.login(email), body: { changes, settings: [] } });

async function setupCase() {
  const s = await doc(t, 'student', 'LOF-26-000001');
  const branch = await doc(t, 'branch', s.branch);
  const fees = (await t.sql<any>("SELECT data FROM docs WHERE type='fee'")).map((r) => JSON.parse(r.data));
  const fee = fees.find((f) => f.branch === branch.id && f.active && branch.programs.includes(f.prog) && f.from <= today() && (!f.to || f.to >= today()));
  expect(fee, 'an active fee at the student’s branch').toBeTruthy();
  return { s, branch, fee };
}
const request = (s: any, fee: any, branch: any, over: any = {}) => ({
  id: 'AP-26-0911',
  type: 'Exceptional Discount',
  status: 'Pending',
  payload: { stu: s.id, prog: fee.prog, pkg: fee.pkg, branch: branch.id, type: '%', value: 20, ...over },
  reason: 'Upgrade to a bigger programme – loyal family',
});

describe('exceptional discount for an existing student', () => {
  it('is requested for the student, approved by Management, then used once for that enrolment', async () => {
    const { s, branch, fee } = await setupCase();
    const asked = await sync(USERS.hassan, [{ coll: 'approvals', id: 'AP-26-0911', op: 'upsert', doc: request(s, fee, branch) }]);
    expect(asked.body.rejected || [], asked.text).toEqual([]);
    const a = await doc(t, 'approval', 'AP-26-0911');
    expect(a).toMatchObject({ status: 'Pending', refKind: 'stu', ref: s.id, branch: branch.id, approverRole: 'Management' });
    expect(a.payload).toMatchObject({ stu: s.id, prog: fee.prog, pkg: fee.pkg, value: 20, orig: fee.amt, final: fee.amt * 0.8 });
    expect(a.summary).toMatch(/existing student/);

    // a second request while one is waiting is refused
    const again = await sync(USERS.hassan, [{ coll: 'approvals', id: 'AP-26-0912', op: 'upsert', doc: { ...request(s, fee, branch), id: 'AP-26-0912' } }]);
    expect(JSON.stringify(again.body)).toMatch(/already pending/);

    // the enrolment with the discount before approval is refused
    const disc = { kind: 'exceptional', ref: a.id, name: 'Exceptional discount', type: '%', value: 20 };
    const e = {
      id: 'EN-26-0911',
      stu: s.id,
      prog: fee.prog,
      branch: branch.id,
      pkg: fee.pkg,
      date: today(),
      status: 'Active',
      cur: fee.cur,
      total: calcFee(fee, disc, false, branch).total,
      discInfo: disc,
      term: 'PT1',
      newStu: false,
    };
    const early = await sync(USERS.hassan, [{ coll: 'enr', id: e.id, op: 'upsert', doc: e }]);
    expect(JSON.stringify(early.body)).toMatch(/not approved/);

    const ok = await sync(USERS.khalid, [
      { coll: 'approvals', id: a.id, op: 'upsert', base: a, doc: { ...a, status: 'Approved', decision: { remarks: 'Fine' } } },
    ]);
    expect(ok.body.rejected || [], ok.text).toEqual([]);

    const enrolled = await sync(USERS.hassan, [{ coll: 'enr', id: e.id, op: 'upsert', doc: e }]);
    expect(enrolled.body.rejected || [], enrolled.text).toEqual([]);
    const saved = await doc(t, 'enrollment', e.id);
    expect(saved.discInfo).toMatchObject({ kind: 'exceptional', ref: a.id, value: 20 });
    expect((await doc(t, 'approval', a.id)).usedBy).toBe(e.id);

    // used once: a second enrolment with it is refused
    const twice = await sync(USERS.hassan, [{ coll: 'enr', id: 'EN-26-0912', op: 'upsert', doc: { ...e, id: 'EN-26-0912' } }]);
    expect(JSON.stringify(twice.body)).toMatch(/already used/);
  });

  it('only for that programme and package, and a sensible value', async () => {
    const { s, branch, fee } = await setupCase();
    const bad = await sync(USERS.hassan, [{ coll: 'approvals', id: 'AP-26-0913', op: 'upsert', doc: { ...request(s, fee, branch, { value: 140 }), id: 'AP-26-0913' } }]);
    expect(JSON.stringify(bad.body)).toMatch(/Invalid discount value/);
    const other = await sync(USERS.hassan, [{ coll: 'approvals', id: 'AP-26-0914', op: 'upsert', doc: { ...request(s, fee, branch, { stu: 'LOF-26-999999' }), id: 'AP-26-0914' } }]);
    expect(JSON.stringify(other.body)).toMatch(/Student or branch not found/);
  });
});
