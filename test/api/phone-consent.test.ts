// Phone call consent works like WhatsApp / e-mail consent: recorded on the lead, read from the import sheet,
// and calling (Exotel click-to-call) is blocked while it is withdrawn – unless the rule is switched off.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => { t = await setup(); });
const lead = 'LD-26-1001';
const setLead = (path: string, json: string) =>
  t.sql(`UPDATE docs SET data=json_set(data,'${path}',json(?)) WHERE type='lead' AND id=?`, json, lead);
const dial = async () => {
  const l = await doc(t, 'lead', lead);
  const me = (await t.sql<any>("SELECT id FROM docs WHERE type='staff' AND json_extract(data,'$.email')=?", USERS.priya))[0];
  await t.sql("UPDATE docs SET data=json_set(data,'$.mobile','+971 50 1112233') WHERE type='staff' AND id=?", me.id);
  await t.sql("UPDATE docs SET data=json_set(data,'$.cslr',?) WHERE type='lead' AND id=?", me.id, l.id);
  return t.call('POST', `/api/v1/leads/${lead}/click-to-call`, { token: await t.login(USERS.priya) });
};

describe('phone call consent', () => {
  it('blocks click-to-call while phone call consent is withdrawn', async () => {
    await setLead('$.ph', 'false');
    const r = await dial();
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/phone-call consent/);
  });

  it('allows the call when consent is given, or was never recorded (older leads)', async () => {
    await setLead('$.ph', 'true');
    expect((await dial()).status).not.toBe(409);
    await t.sql("UPDATE docs SET data=json_remove(data,'$.ph') WHERE type='lead' AND id=?", lead);
    expect((await dial()).status).not.toBe(409);
  });

  it('does not block when the rule is switched off', async () => {
    await setLead('$.ph', 'false');
    await t.sql("UPDATE settings SET data=json_set(data,'$.consentReq.ph',json('false')) WHERE key='cfg'");
    expect((await dial()).status).not.toBe(409);
  });

  it('reads the Phone call consent column on import (empty = Yes)', async () => {
    const row = (n: number, ph: string) => ({ row: n, enq: '20/11/2026 19:09:12', student: `Ph Kid ${n}`, parent: `Ph Parent ${n}`, phone: `+971 55 11500${n}0`, branch: 'KRM', prog: 'ROB', ph });
    const r = await t.call('POST', '/api/v1/leads/import', { token: await t.login(USERS.hassan), body: { dryRun: false, rows: [row(2, 'No'), row(3, ''), row(4, 'maybe')] } });
    expect(r.body.results[2].message).toMatch(/Phone call consent must be Yes or No/);
    const ph = async (n: number) => JSON.parse((await t.sql<any>("SELECT data FROM docs WHERE type='lead' AND json_extract(data,'$.student')=?", `Ph Kid ${n}`))[0].data).ph;
    expect(await ph(2)).toBe(false);
    expect(await ph(3)).toBe(true);
  });
});
