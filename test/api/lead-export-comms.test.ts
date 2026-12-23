// Leads → Export "with communication log": every WhatsApp, e-mail and call of each lead, on its row and one row per
// communication; "without" stays exactly as before.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});
const exp = async (body: any, email = USERS.admin) =>
  t.call('POST', '/api/v1/leads/export', { token: await t.login(email), body });

/** A lead that has both seeded calls and messages. */
async function busyLead() {
  const r = await t.sql<any>(
    "SELECT ref1 id FROM docs WHERE type='call' AND ref1 IN (SELECT ref1 FROM docs WHERE type='comm') LIMIT 1",
  );
  expect(r.length, 'a seeded lead with calls and messages').toBe(1);
  return r[0].id as string;
}

describe('lead export with the communication log', () => {
  it('without: the rows are as before and no log is sent', async () => {
    const id = await busyLead();
    const r = await exp({ ids: [id] });
    expect(r.status, r.text).toBe(200);
    expect(r.body.comms).toBeUndefined();
    expect(r.body.rows[0].commLog).toBeUndefined();
  });

  it('with: counts, last contact and the full log on the row, plus one entry per communication', async () => {
    const id = await busyLead();
    const nCalls = (await t.sql<any>("SELECT id FROM docs WHERE type='call' AND ref1=?", id)).length;
    const comms = (await t.sql<any>("SELECT data FROM docs WHERE type='comm' AND ref1=?", id)).map((x) =>
      JSON.parse(x.data),
    );
    const r = await exp({ ids: [id], comms: true });
    expect(r.status, r.text).toBe(200);
    const row = r.body.rows[0];
    expect(row.commTotal).toBe(nCalls + comms.length);
    expect(row.commCalls).toBe(nCalls);
    expect(row.commWa + row.commEmail).toBeLessThanOrEqual(comms.length);
    expect(row.commLast).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
    const lines = row.commLog.split('\n');
    expect(lines).toHaveLength(row.commTotal);
    expect(lines[0]).toMatch(/^\[\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}\] (Phone call|WhatsApp|Email|\S+) · /);
    expect(row.commLog).toContain('Phone call');
    expect(r.body.comms).toHaveLength(row.commTotal);
    // oldest first, every entry has the mode and the lead
    const at = r.body.comms.map((e: any) => e.at);
    expect([...at].sort()).toEqual(at);
    for (const e of r.body.comms) expect(e).toMatchObject({ lead: id, mode: expect.any(String), dir: expect.any(String) });
    const m = comms.find((c) => c.text);
    if (m) expect(r.body.comms.some((e: any) => e.text === String(m.text).trim())).toBe(true);
    // the audit says it held the log
    const a = await t.sql<any>(
      "SELECT data FROM docs WHERE type='audit' AND json_extract(data,'$.act')='Leads exported' ORDER BY rowid DESC LIMIT 1",
    );
    expect(JSON.parse(a[0].data).detail || JSON.parse(a[0].data).det || a[0].data).toMatch(/communication log/);
  });

  it('shows remarks and who made the call', async () => {
    const id = await busyLead();
    const call = JSON.parse((await t.sql<any>("SELECT data FROM docs WHERE type='call' AND ref1=? LIMIT 1", id))[0].data);
    await t.sql(
      "UPDATE docs SET data=json_set(data,'$.remark',json(?)) WHERE type='call' AND id=?",
      JSON.stringify({ text: 'Wants the weekend batch', by: 'X', at: new Date().toISOString() }),
      call.id,
    );
    const r = await exp({ ids: [id], comms: true });
    expect(r.body.rows[0].commLog).toContain('Remarks: Wants the weekend batch');
    const e = r.body.comms.find((x: any) => x.remarks === 'Wants the weekend batch');
    expect(e.mode).toBe('Phone call');
  });

  it('a lead without any communication gets zeros and an empty log', async () => {
    const r0 = await t.sql<any>(
      "SELECT id FROM docs WHERE type='lead' AND id NOT IN (SELECT ref1 FROM docs WHERE type IN ('call','comm') AND ref1 IS NOT NULL) LIMIT 1",
    );
    if (!r0.length) return; // every seeded lead has communications
    const r = await exp({ ids: [r0[0].id], comms: true });
    expect(r.body.rows[0]).toMatchObject({ commTotal: 0, commLog: '' });
    expect(r.body.comms).toEqual([]);
  });

  it('is still for the System Administrator only', async () => {
    const id = await busyLead();
    expect((await exp({ ids: [id], comms: true }, USERS.priya)).status).toBe(403);
  });
});
