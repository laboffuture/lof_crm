// Sandbox (Easebuzz test checkout) payment links can be e-mailed on development/UAT to confirm the flow;
// never on production and never by WhatsApp.
import { describe, it, expect } from 'vitest';
import { setup, USERS } from '../helpers/app';

async function sandboxLink(APP_ENV: string) {
  const t = await setup({ APP_ENV } as any);
  const rows = await t.sql<any>("SELECT data FROM docs WHERE type='enrollment'");
  let enr: any;
  for (const r of rows) {
    const e = JSON.parse(r.data);
    const s = (await t.sql<any>("SELECT data FROM docs WHERE type='student' AND id=?", e.stu))[0];
    if (s && JSON.parse(s.data).parents?.[0]?.email) {
      enr = e;
      break;
    }
  }
  expect(enr).toBeTruthy();
  await t.sql(
    "INSERT INTO payment_links (id,provider,provider_ref,enrollment_id,amount,currency,url,status,created_by,is_test,expires_at,kind) VALUES ('TST-PL-TESTMAIL','easebuzz-test','x',?,100,'INR','https://testpay.easebuzz.in/pay/abc','created','QA',1,?,'collect')",
    enr.id,
    new Date(Date.now() + 36e5).toISOString(),
  );
  const token = await t.login(USERS.admin);
  const send = (channel: string) =>
    t.call('POST', '/api/v1/payments/links/TST-PL-TESTMAIL/send', {
      token,
      headers: { 'x-lof-csrf': '1' },
      body: { channel },
    });
  return { t, send };
}

describe('sandbox payment link e-mail', () => {
  it('e-mails the test link to the parent on development/UAT', async () => {
    const { t, send } = await sandboxLink('development');
    const r = await send('Email');
    expect(r.status, r.text).toBe(200);
    const row = (await t.sql<any>("SELECT sent_via, sends FROM payment_links WHERE id='TST-PL-TESTMAIL'"))[0];
    expect(row.sent_via).toBe('Email');
    expect(row.sends).toBe(1);
  });

  it('refuses WhatsApp for sandbox links', async () => {
    const { send } = await sandboxLink('development');
    expect((await send('WhatsApp')).status).toBe(409);
  });

  it('refuses sandbox links on production', async () => {
    const { send } = await sandboxLink('production');
    expect((await send('Email')).status).toBe(409);
  });
});
