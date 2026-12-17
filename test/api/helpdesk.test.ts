// Helpdesk: every role gets its own share of the tickets, the server decides priority, routing and status changes, and a
// repeated click never raises a ticket twice.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';
import { remindTickets } from '../../src/domain/helpdesk';
import { Repo } from '../../src/lib/db';

let t: TestCtx;
const call = async (email: string, method: string, path = '', body?: any) =>
  t.call(method, '/api/v1/helpdesk' + path, { token: await t.login(email), body });
let n = 0;
const form = (over: any = {}) => ({
  key: `ticket-form-key-${String(++n).padStart(6, '0')}`,
  cat: 'it',
  sub: 'Projector / display',
  branch: 'KRM',
  area: 'Lab 2',
  impact: 'slow',
  title: 'Projector not working',
  desc: 'No picture since this morning.',
  ...over,
});
const raise = async (email: string, over: any = {}) => {
  const r = await call(email, 'POST', '/tickets', form(over));
  expect(r.status, r.text).toBe(201);
  return r.body.ticket;
};
const seen = async (email: string) => (await call(email, 'GET')).body.tickets.map((x: any) => x.id).sort();
const act = (email: string, id: string, body: any) => call(email, 'POST', `/tickets/${id}/action`, body);
const idOf = async (email: string) =>
  (await t.sql<any>("SELECT id FROM docs WHERE type='staff' AND ref1=?", email))[0].id as string;
const team = async (name: string, ...emails: string[]) => {
  const r = await call(USERS.admin, 'PUT', '/settings', { teams: { [name]: await Promise.all(emails.map(idOf)) } });
  expect(r.status, r.text).toBe(200);
};
const notes = async (email: string) =>
  (await t.call('GET', '/api/v1/notifications', { token: await t.login(email) })).body.items.filter(
    (x: any) => x.type === 'helpdesk',
  );
let other: string; // the branch of the second counsellor

beforeEach(async () => {
  t = await setup();
  const branch = async (email: string) => (await doc(t, 'staff', await idOf(email))).branch as string;
  expect(await branch(USERS.priya)).toBe('KRM');
  expect(await branch(USERS.hassan)).toBe('KRM');
  other = await branch(USERS.fatima);
  expect(other).not.toBe('KRM');
});

describe('who sees which tickets', () => {
  it('counsellor: own; branch head and reception: their branches; management and system administrator: all', async () => {
    // Reception at the other branch only
    const layla = await idOf(USERS.layla);
    await t.sql(
      "UPDATE docs SET branch=?, data=json_set(data,'$.branch',?) WHERE type='staff' AND id=?",
      other,
      other,
      layla,
    );
    await t.sql("UPDATE settings SET data=json_remove(data,'$.'||?) WHERE key='scope'", layla);
    const a = await raise(USERS.priya);
    const b = await raise(USERS.fatima, { branch: other });
    const c = await raise(USERS.hassan);
    const all = [a.id, b.id, c.id].sort();
    expect(await seen(USERS.priya)).toEqual([a.id]);
    expect(await seen(USERS.fatima)).toEqual([b.id]);
    expect(await seen(USERS.hassan)).toEqual([a.id, c.id].sort());
    expect(await seen(USERS.layla)).toEqual([b.id]);
    expect(await seen(USERS.khalid)).toEqual(all);
    expect(await seen(USERS.admin)).toEqual(all);
    // Not by guessing the number either
    expect((await call(USERS.priya, 'GET', '/tickets/' + b.id)).status).toBe(404);
    expect((await act(USERS.priya, b.id, { do: 'comment', text: 'hello' })).status).toBe(404);
  });

  it('a support team member sees and handles the tickets of that team everywhere', async () => {
    await team('IT & Platform', USERS.fatima);
    const a = await raise(USERS.priya);
    await raise(USERS.priya, { cat: 'fac', sub: 'Cleaning' });
    expect(await seen(USERS.fatima)).toEqual([a.id]);
    expect((await act(USERS.fatima, a.id, { do: 'start' })).body.ticket).toMatchObject({ status: 'In progress' });
  });

  it('keeps a safety ticket from the branch roles and its subject out of notifications', async () => {
    await team('Safeguarding', USERS.nadia);
    const s = await raise(USERS.priya, {
      cat: 'saf',
      sub: 'Student incident',
      title: 'Secret subject',
      impact: 'block',
    });
    expect(s.prio).toBe('Critical');
    expect(await seen(USERS.hassan)).toEqual([]);
    expect(await seen(USERS.nadia)).toEqual([s.id]);
    expect(await seen(USERS.khalid)).toEqual([s.id]);
    const told = await notes(USERS.nadia);
    expect(told).toHaveLength(1);
    expect(told[0].text).not.toContain('Secret');
    expect(await notes(USERS.hassan)).toHaveLength(0);
    const hint = await call(USERS.hassan, 'GET', '/similar?branch=KRM&area=Lab%202&cat=saf&sub=Student%20incident');
    expect(hint.body).toEqual({ open: [], recent: 0 });
  });
});

describe('raising', () => {
  it('sets the priority and number on the server and raises once for a repeated click', async () => {
    const f = form({ impact: 'block', prio: 'Low', status: 'Closed' });
    const rs = await Promise.all([1, 2, 3].map(() => call(USERS.priya, 'POST', '/tickets', f)));
    expect(new Set(rs.map((r) => r.body.ticket.id)).size).toBe(1);
    expect(rs[0].body.ticket).toMatchObject({ prio: 'High', status: 'New', byName: expect.any(String) });
    expect(rs[0].body.ticket.id).toMatch(/^LOF-T-\d{4,}$/);
    expect(await t.sql("SELECT id FROM docs WHERE type='ticket'")).toHaveLength(1);
  });

  it('refuses a wrong category, area or branch', async () => {
    for (const [over, field] of [
      [{ cat: 'constructor' }, 'cat'],
      [{ sub: 'Cleaning' }, 'sub'],
      [{ area: 'Moon' }, 'area'],
      [{ branch: other }, 'branch'],
      [{ desc: 'short' }, 'desc'],
    ] as const) {
      const r = await call(USERS.priya, 'POST', '/tickets', form(over));
      expect(r.status).toBe(422);
      expect(r.body.details.field).toBe(field);
    }
    expect((await call(USERS.priya, 'POST', '/tickets', form({ problem: true }))).status).toBe(403);
  });
});

describe('workflow', () => {
  it('new → assigned → in progress → resolved → reopened → closed, with each side told', async () => {
    const a = await raise(USERS.priya);
    const hassan = await idOf(USERS.hassan);
    expect((await act(USERS.priya, a.id, { do: 'start' })).status).toBe(403);
    expect((await act(USERS.khalid, a.id, { do: 'assign', to: await idOf(USERS.fatima) })).status).toBe(422);
    const given = await act(USERS.khalid, a.id, { do: 'assign', to: hassan });
    expect(given.body.ticket).toMatchObject({ status: 'Assigned', asg: hassan });
    expect((await notes(USERS.hassan)).some((x: any) => x.text.includes('assigned to you'))).toBe(true);
    const early = await act(USERS.hassan, a.id, { do: 'resolve', root: 'Wear & tear', note: 'x' });
    expect(early.status).toBe(409);
    await act(USERS.hassan, a.id, { do: 'start' });
    expect((await act(USERS.hassan, a.id, { do: 'resolve', note: 'x' })).body.details.field).toBe('root');
    const r = await act(USERS.hassan, a.id, { do: 'resolve', root: 'Wear & tear', note: 'New lamp' });
    expect(r.body.ticket).toMatchObject({ status: 'Resolved', root: 'Wear & tear' });
    const back = await act(USERS.priya, a.id, { do: 'reopen', text: 'Still dark' });
    expect(back.body.ticket).toMatchObject({ status: 'Reopened', reopens: 1, resolvedAt: null });
    await act(USERS.hassan, a.id, { do: 'start' });
    await act(USERS.hassan, a.id, { do: 'resolve', root: 'Hardware failure', note: 'New projector' });
    expect((await act(USERS.priya, a.id, { do: 'close' })).body.ticket.status).toBe('Closed');
    expect((await act(USERS.hassan, a.id, { do: 'start' })).status).toBe(409);
  });

  it('hides internal notes from the requester', async () => {
    const a = await raise(USERS.priya);
    await act(USERS.hassan, a.id, { do: 'comment', text: 'Budget issue', internal: true });
    await act(USERS.hassan, a.id, { do: 'comment', text: 'On our way' });
    const texts = async (e: string) =>
      (await call(e, 'GET', '/tickets/' + a.id)).body.ticket.act.map((x: any) => x.text);
    expect(await texts(USERS.hassan)).toContain('Budget issue');
    expect(await texts(USERS.priya)).not.toContain('Budget issue');
    expect(await texts(USERS.priya)).toContain('On our way');
    expect((await act(USERS.priya, a.id, { do: 'comment', text: 'x', internal: true })).status).toBe(403);
  });

  it('stops the clock on hold and reminds once per stage', async () => {
    const a = await raise(USERS.priya); // Medium: 24 hours
    const repo = new Repo(t.env.DB, 'System');
    const later = (h: number) => Date.now() + h * 3600e3;
    expect(await remindTickets(repo, later(10))).toBe(0);
    await act(USERS.hassan, a.id, { do: 'assign', to: await idOf(USERS.hassan) });
    expect(await remindTickets(repo, later(20))).toBe(1);
    expect(await remindTickets(repo, later(20))).toBe(0);
    await act(USERS.hassan, a.id, { do: 'hold', reason: 'Waiting for vendor' });
    expect(await remindTickets(repo, later(100))).toBe(0);
    const since = new Date(Date.now() - 5 * 3600e3).toISOString();
    await t.sql("UPDATE docs SET data=json_set(data,'$.holdAt',?) WHERE type='ticket'", since);
    const back = (await act(USERS.hassan, a.id, { do: 'start' })).body.ticket;
    expect(Math.round(back.held / 3600e3)).toBe(5);
    expect(await remindTickets(repo, later(27))).toBe(0); // 24 hours + 5 on hold
    expect(await remindTickets(repo, later(60))).toBe(1);
    expect((await notes(USERS.khalid)).some((x: any) => x.text.includes('twice its target'))).toBe(true);
  });
});

describe('settings', () => {
  it('only for Management and System Administrator; checks the hours', async () => {
    expect((await call(USERS.hassan, 'PUT', '/settings', {})).status).toBe(403);
    expect((await call(USERS.hassan, 'GET')).body.settings).toBeNull();
    expect((await call(USERS.khalid, 'PUT', '/settings', { sla: { High: 0 } })).body.details.field).toBe('sla_High');
    const r = await call(USERS.khalid, 'PUT', '/settings', {
      sla: { High: 6 },
      areas: { KRM: ['Roof', ' Roof ', ''] },
    });
    expect(r.body).toMatchObject({ sla: { High: 6, Low: 72 }, areas: { KRM: ['Roof'] } });
    await raise(USERS.priya, { area: 'Roof' });
  });
});
