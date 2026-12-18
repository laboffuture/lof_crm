// E-mail templates may carry attachments (optional). They are uploaded to the CRM, listed on the template, and sent
// with every e-mail made from the template – individual, bulk and automated.
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, doc, type TestCtx } from '../helpers/app';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});
const upload = async (name: string, raw: string, email = USERS.admin) =>
  t.call('POST', '/api/v1/mail/template-files', {
    token: await t.login(email),
    raw,
    headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) },
  });
const bootCfg = async () =>
  (await t.call('GET', '/api/v1/bootstrap', { token: await t.login(USERS.admin) })).body.data.cfg;
const saveTpls = async (fn: (list: any[]) => void) => {
  const c = await bootCfg();
  fn(c.emailTpls);
  return t.call('PUT', '/api/v1/sync', {
    token: await t.login(USERS.admin),
    body: { changes: [], settings: [{ key: 'cfg', doc: c }] },
  });
};
const savedTpl = async (id: string) =>
  JSON.parse((await t.sql<any>("SELECT data FROM settings WHERE key='cfg'"))[0].data).emailTpls.find(
    (x: any) => x.id === id,
  );
const lastLog = async () =>
  JSON.parse(
    (await t.sql<any>("SELECT request FROM integration_logs WHERE integration='email' ORDER BY id DESC LIMIT 1"))[0]
      .request,
  );
const one = async (q: string) => JSON.parse((await t.sql<any>(q))[0].data);

describe('e-mail template attachments', () => {
  it('uploads a file, keeps it on the template and lets administrators open it', async () => {
    const up = await upload('Term calendar 2026.pdf', '%PDF-1.4 calendar');
    expect(up.status, up.text).toBe(201);
    expect(up.body.file).toMatchObject({ name: 'Term calendar 2026.pdf', type: 'application/pdf', size: 17 });
    // the browser's idea of the name or size is replaced by what was stored
    const r = await saveTpls((l) => {
      l.find((x) => x.id === 'ET5').files = [{ id: up.body.file.id, name: 'renamed.exe', size: 1 }];
    });
    expect(r.status, r.text).toBe(200);
    expect((await savedTpl('ET5')).files).toEqual([up.body.file]);
    const open = await t.call('GET', '/api/v1/mail/template-files/' + up.body.file.id, {
      token: await t.login(USERS.admin),
    });
    expect(open.text).toBe('%PDF-1.4 calendar');
    expect(open.headers.get('content-type')).toBe('application/pdf');
    // a template without attachments stays as it was
    expect((await savedTpl('ET1')).files).toBeUndefined();
  });

  it('refuses unknown files, other kinds of file and people who cannot edit the configuration', async () => {
    expect((await upload('setup.exe', 'MZ')).body.details.field).toBe('file');
    expect((await upload('notes.pdf', 'x', USERS.priya)).status).toBe(403);
    const r = await saveTpls((l) => {
      l[0].files = [{ id: 'ETF-0000000000000000' }];
    });
    expect(r.body.rejected?.[0]?.reason || r.body.error).toMatch(/attachment was not found/);
  });

  it('sends the files with an e-mail written from the template, to a lead and to a student', async () => {
    const up = await upload('Brochure.pdf', '%PDF brochure');
    await saveTpls((l) => {
      l.find((x) => x.id === 'ET5').files = [up.body.file];
    });
    const l = await one(
      "SELECT data FROM docs WHERE type='lead' AND json_extract(data,'$.email')<>'' AND json_extract(data,'$.em')=1 LIMIT 1",
    );
    const s = await one(
      "SELECT data FROM docs WHERE type='student' AND json_extract(data,'$.parents[0].email')<>'' LIMIT 1",
    );
    const send = async (target: any, templateId?: string) =>
      t.call('POST', '/api/v1/mail/compose', {
        token: await t.login(USERS.admin),
        body: {
          targets: [target],
          template: 'Progress update',
          templateId,
          subject: 'Hello {student_name}',
          body: 'News.',
        },
      });
    expect((await send({ type: 'lead', id: l.id }, 'ET5')).body.queued).toBe(1);
    expect((await lastLog()).attachments).toEqual([
      { filename: 'Brochure.pdf', contentType: 'application/pdf', bytes: 13 },
    ]);
    const cm = await one(
      `SELECT data FROM docs WHERE type='comm' AND json_extract(data,'$.lead')='${l.id}' ORDER BY rowid DESC LIMIT 1`,
    );
    expect(cm).toMatchObject({ status: 'Sent (mock)', attached: ['Brochure.pdf'] });

    expect((await send({ type: 'student', id: s.id }, 'ET5')).body.queued).toBe(1);
    expect((await lastLog()).attachments).toEqual([
      { filename: 'Brochure.pdf', contentType: 'application/pdf', bytes: 13 },
    ]);
    expect((await doc(t, 'student', s.id)).comm.at(-1)).toMatchObject({
      status: 'Sent (mock)',
      attached: ['Brochure.pdf'],
    });

    // without a template, nothing is attached
    await send({ type: 'student', id: s.id });
    expect((await lastLog()).attachments).toBeUndefined();
  });
});
