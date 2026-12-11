// Student 360 → edit personal details and parents / guardians. Student ID, branch, family and registration date
// stay permanent; edited values get the same checks as at registration.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';
import { calcFee, dayKey } from '../../src/domain/core';

let t: TestCtx;
beforeEach(async () => { t = await setup(); });
const sync = async (email: string, changes: any[]) => t.call('PUT', '/api/v1/sync', { token: await t.login(email), body: { changes } });
const SID = 'LOF-26-000004';
const edit = async (patch: any) => {
  const s = await doc(t, 'student', SID);
  return sync(USERS.admin, [{ coll: 'students', id: SID, op: 'upsert', doc: { ...s, ...patch }, base: s }]);
};

describe('editing a student', () => {
  it('saves personal details', async () => {
    const r = await edit({ first: 'Dhruv', last: 'Iyer-Rao', dob: '2014-03-02', nat: 'Indian', school: 'DPS', grade: '7', curr: 'CBSE', address: 'Koramangala, Bengaluru', email: 'dhruv@example.com', mobile: '+91 98765 00000' });
    expect(r.status).toBe(200);
    expect(await doc(t, 'student', SID)).toMatchObject({ last: 'Iyer-Rao', dob: '2014-03-02', school: 'DPS', curr: 'CBSE', email: 'dhruv@example.com' });
  });

  it('checks the values', async () => {
    expect((await edit({ first: '  ' })).body.error).toMatch(/name are required/);
    expect((await edit({ dob: '2999-01-01' })).body.error).toMatch(/Date of birth/);
    expect((await edit({ email: 'not-an-email' })).body.error).toMatch(/e-mail is not valid/);
    expect((await edit({ mobile: 'abc' })).body.error).toMatch(/mobile is not valid/);
  });

  it('keeps student ID, branch, family and registration date permanent', async () => {
    expect((await edit({ fam: 'FAM-X' })).body.error).toMatch(/permanent/);
    expect((await edit({ reg: '2020-01-01' })).body.error).toMatch(/permanent/);
  });

  it('edits parents / guardians; the main one needs a valid e-mail', async () => {
    const s = await doc(t, 'student', SID);
    const p0 = { ...s.parents[0], name: 'Ramesh K. Iyer', mobile: '+91 98765 43412' };
    expect((await edit({ parents: [p0, { name: 'Lakshmi Iyer', rel: 'Mother', email: 'lakshmi@example.com', mobile: '+91 98765 43413', job: '—' }] })).status).toBe(200);
    expect((await doc(t, 'student', SID)).parents.map((p: any) => p.name)).toEqual(['Ramesh K. Iyer', 'Lakshmi Iyer']);
    expect((await edit({ parents: [{ ...p0, email: 'bad' }] })).body.error).toMatch(/main parent/);
    expect((await edit({ parents: [] })).body.error).toMatch(/main parent/);
    expect((await edit({ parents: [p0, { name: '', email: 'x@example.com' }] })).body.error).toMatch(/needs a name/);
  });

  it('keeps a guardian ID through contact changes and reuses it for a sibling', async () => {
    const original = await doc(t, 'student', SID);
    const guardian = { ...original.parents[0], email: 'updated-guardian@example.com' };
    expect(guardian.id).toMatch(/^PAR-/);
    expect((await edit({ parents: [guardian] })).status).toBe(200);
    expect((await doc(t, 'student', SID)).parents[0]).toMatchObject({ id: guardian.id, email: guardian.email });
    expect((await doc(t, 'student', SID)).fam).toBe(original.fam);

    const sibling = {
      id: 'LOF-26-000901', first: 'QA', last: 'Sibling', branch: 'BLR', dob: '2015-04-17',
      email: 'qa-sibling@example.com', parents: [
        { ...guardian, id: 'CLIENT-ID', email: guardian.email.toUpperCase() },
        { name: 'Second Guardian', email: 'second-guardian@example.com', mobile: guardian.mobile },
      ],
    };
    const fee = await doc(t, 'fee', 'FEE-024');
    const branch = await doc(t, 'branch', sibling.branch);
    const enrollment = { id: 'EN-26-0901', stu: sibling.id, branch: sibling.branch, prog: fee.prog, pkg: fee.pkg,
      date: dayKey(new Date()), term: 'PT1', total: calcFee(fee, null, true, branch).total };
    const registered = await sync(USERS.admin, [
      { coll: 'students', id: sibling.id, op: 'upsert', doc: sibling },
      { coll: 'enr', id: enrollment.id, op: 'upsert', doc: enrollment },
    ]);
    expect(registered.status, registered.text).toBe(200);
    const saved = await doc(t, 'student', sibling.id);
    expect(saved.parents[0].id).toBe(guardian.id);
    expect(saved.parents[1].id).toMatch(/^PAR-/);
    expect(saved.parents[1].id).not.toBe(guardian.id);
    const mismatched = await edit({ parents: [guardian, { name: 'Different person', email: guardian.email }] });
    expect(mismatched.status).toBe(409);
    expect(mismatched.body.error).toMatch(/different guardian details/);
  });
});
