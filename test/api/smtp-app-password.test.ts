// Configuration → Email Outgoing: Google shows an app password as four groups with spaces. Copied as shown, the
// spaces must not be saved, or Gmail answers "535 5.7.8 Username and Password not accepted".
import { describe, it, expect, beforeEach } from 'vitest';
import { setup, USERS, type TestCtx } from '../helpers/app';
import { decryptSecret } from '../../src/lib/totp';

let t: TestCtx;
beforeEach(async () => {
  t = await setup();
});
const save = async (host: string, pass: string) => {
  const r = await t.call('PUT', '/api/v1/mail/smtp', {
    token: await t.login(USERS.admin),
    body: { host, port: 465, security: 'ssl', user: 'crm@example.com', from: 'crm@example.com', pass },
  });
  expect(r.status, r.text).toBe(200);
  const row = (await t.sql<any>("SELECT data FROM settings WHERE key='smtp_pass'"))[0];
  return decryptSecret(JSON.parse(row.data).enc, (t.env as any).JWT_SECRET);
};

describe('SMTP app password', () => {
  it('drops the spaces of a Gmail app password', async () => {
    expect(await save('smtp.gmail.com', ' abcd efgh ijkl mnop ')).toBe('abcdefghijklmnop');
  });
  it('keeps other servers’ passwords exactly as typed', async () => {
    expect(await save('mail.example.com', 'pass with spaces')).toBe('pass with spaces');
  });
});
