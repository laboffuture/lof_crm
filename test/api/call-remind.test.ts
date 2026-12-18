// Call dashboard: management and branch heads remind a counsellor of an open call; only that counsellor is told.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
let id: string, owner: string, lead: string;
const remind = async (email: string, task = id) =>
  t.call('POST', `/api/v1/tasks/${task}/remind`, { token: await t.login(email) });
const told = async (email: string) =>
  (await t.call('GET', '/api/v1/notifications', { token: await t.login(email) })).body.items.filter((x: any) =>
    / reminds you: /.test(x.text),
  );

beforeEach(async () => {
  t = await setup();
  owner = (await t.sql<any>("SELECT id FROM docs WHERE type='staff' AND ref1=?", USERS.priya))[0].id;
  const row = (
    await t.sql<any>(
      `SELECT t.id, t.ref1 FROM docs t JOIN docs l ON l.type='lead' AND l.id=t.ref1
       WHERE t.type='task' AND t.status='Pending' AND t.owner=? AND l.branch='KRM' LIMIT 1`,
      owner,
    )
  )[0];
  expect(row, 'a seeded open follow-up').toBeTruthy();
  id = row.id;
  lead = row.ref1;
});

describe('call reminder', () => {
  it('management and the branch head can send one; it is written in the lead history', async () => {
    const r = await remind(USERS.khalid);
    expect(r.status, r.text).toBe(200);
    expect((await doc(t, 'lead', lead)).events.at(-1).text).toMatch(/^Reminder sent to /);
    expect(await told(USERS.priya)).toHaveLength(1);
    expect(await told(USERS.hassan)).toHaveLength(0);
    // Not again at once, by anyone
    expect((await remind(USERS.hassan)).status).toBe(409);
    expect(await told(USERS.priya)).toHaveLength(1);
  });

  it('refuses counsellors, reception, other branches and calls that are done', async () => {
    expect((await remind(USERS.priya)).status).toBe(403);
    expect((await remind(USERS.layla)).status).toBe(403);
    expect((await remind(USERS.khalid, 'T-999999')).status).toBe(404);
    await t.sql("UPDATE docs SET branch='BLR', data=json_set(data,'$.branch','BLR') WHERE type='lead' AND id=?", lead);
    expect((await remind(USERS.hassan)).status).toBe(403);
    await t.sql("UPDATE docs SET status='Done', data=json_set(data,'$.status','Done') WHERE type='task' AND id=?", id);
    expect((await remind(USERS.khalid)).status).toBe(409);
    expect(await told(USERS.priya)).toHaveLength(0);
  });
});
