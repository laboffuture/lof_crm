// Settings → Communication: each automatic message can be switched off for chosen lead sources (cfg.comms[].skipSrc).
import { beforeEach, describe, expect, it } from 'vitest';
import { setup, doc, USERS, type TestCtx } from '../helpers/app';
import { autoForSource, calcFee } from '../../src/domain/core';

let t: TestCtx;
beforeEach(async () => { t = await setup(); });

const skip = (id: string, skipSrc: string[]) =>
  t.setCfg((cfg) => { Object.assign(cfg.comms.find((x: any) => x.id === id), { auto: true, skipSrc }); });
const sync = async (email: string, changes: any[]) =>
  t.call('PUT', '/api/v1/sync', { token: await t.login(email), body: { changes } });
let n = 0;
async function newLead(src: string) {
  const b = await doc(t, 'branch', 'BLR');
  const r = await t.call('POST', '/api/v1/leads', {
    token: await t.login(USERS.admin),
    body: { student: 'Src Kid', parent: 'Src Parent', phone: `+9198765400${10 + n++}`, email: `src${n}@example.com`, branch: 'BLR', prog: b.programs[0], src, wa: true, em: true },
  });
  expect(r.status).toBe(201);
  const rows = await t.sql<any>("SELECT data FROM docs WHERE type='comm' AND ref1=?", r.body.lead.id);
  return { lead: r.body.lead, sent: rows.map((x) => JSON.parse(x.data).tplId).sort() };
}

describe('automatic messages per lead source', () => {
  it('a source is on unless switched off; Manual and no source count as Walk-in', () => {
    const tpl = { auto: true, skipSrc: ['Walk-in'] };
    expect(autoForSource({ auto: true }, 'Website')).toBe(true);
    expect(autoForSource(tpl, 'Website')).toBe(true);
    for (const src of ['Walk-in', 'Manual', undefined]) expect(autoForSource(tpl, src)).toBe(false);
    expect(autoForSource({ auto: false, skipSrc: [] }, 'Website')).toBe(false);
    expect(autoForSource(undefined, 'Website')).toBe(false);
  });

  it('only the switched-off template is stopped, and only for that source', async () => {
    await skip('T1', ['Walk-in']);
    await skip('T2', []);
    await skip('T3', []);
    const walkIn = await newLead('Walk-in');
    expect(walkIn.sent).toEqual(['T2', 'T3']);
    expect((await newLead('Referral')).sent).toEqual(['T1', 'T2', 'T3']);
  });

  it('a lead saved from the screen follows the server setting, even when the browser had an older one', async () => {
    await skip('T1', ['Walk-in']);
    const b = await doc(t, 'branch', 'BLR');
    const lead = { id: 'LD-26-099901', student: 'Old', parent: 'Browser', phone: '+919876540099', email: 'o@example.com', branch: 'BLR', prog: b.programs[0], src: 'Walk-in', cat: 'New', stage: 'New Lead', cslr: null, wa: true, em: true, events: [], assign: [] };
    const tpl = (await t.sql<any>("SELECT data FROM settings WHERE key='cfg'")).map((x) => JSON.parse(x.data))[0].comms.find((x: any) => x.id === 'T1');
    const msg = (id: string, by: string) => ({ coll: 'comms', id, op: 'upsert', doc: { id, lead: lead.id, ch: 'WhatsApp', tpl: tpl.n, text: 'Hi', status: 'Queued', by } });
    await t.d1.prepare("UPDATE sequences SET value=200000 WHERE name='lead'").run();
    const r = await sync(USERS.admin, [{ coll: 'leads', id: lead.id, op: 'upsert', doc: lead }, msg('CM9001', 'System')]);
    expect(r.body.error).toBeUndefined();
    expect((await doc(t, 'comm', 'CM9001')).status).toBe('Not sent – switched off for Walk-in leads');
    // a person may still send the same template by hand
    await sync(USERS.admin, [msg('CM9002', 'System')]);
    expect((await doc(t, 'comm', 'CM9002')).status).toMatch(/^Sent/);
  });

  it('the enrolment welcome follows the source too; an enrolment without a lead is Walk-in', async () => {
    const fees = (await t.sql<any>("SELECT data FROM docs WHERE type='fee'")).map((r) => JSON.parse(r.data));
    const branch = await doc(t, 'branch', 'BLR');
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });
    const fee = fees.find((f) => f.branch === 'BLR' && f.active && branch.programs.includes(f.prog) && f.from <= day);
    const enrol = async (k: number) => {
      const s = { id: `LOF-26-00090${k}`, first: 'Wel', last: 'Kid', dob: '2014-02-02', branch: 'BLR', fam: `FAM-26-090${k}`, parents: [{ name: `Wel ${k}`, rel: 'Father', email: `wel${k}@example.com`, mobile: `+91 98 4000 001${k}` }], status: 'Active', comm: [{ ch: 'Email', tpl: 'Enrolment welcome', text: 'x' }] };
      const e = { id: `EN-26-090${k}`, stu: s.id, prog: fee.prog, branch: 'BLR', pkg: fee.pkg, date: day, status: 'Active', cur: fee.cur, total: calcFee(fee, null, true, branch).total, discInfo: null, term: 'PT1' };
      const r = await sync(USERS.admin, [{ coll: 'students', id: s.id, op: 'upsert', doc: s }, { coll: 'enr', id: e.id, op: 'upsert', doc: e }]);
      expect(r.body.error).toBeUndefined();
      return (await doc(t, 'student', s.id)).comm[0].status;
    };
    await skip('T4', ['Website']);
    expect(await enrol(1)).toMatch(/^Sent/);
    await skip('T4', ['Walk-in']);
    expect(await enrol(2)).toBe('Recorded (not sent)');
  });
});
