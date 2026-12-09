// The self-service reset code is shown on screen only on a developer's own machine. A deployed UAT/staging copy is
// public, so returning it there would let anyone who knows a staff e-mail take over that account.
import { describe, it, expect } from 'vitest';
import { setup, USERS } from '../helpers/app';

const request = async (APP_ENV: string) => {
  const t = await setup({ APP_ENV } as any);
  return t.call('POST', '/api/v1/auth/forgot-password/request', { body: { email: USERS.admin } });
};

describe('forgot-password reset code', () => {
  it('is never returned on staging, test or production', async () => {
    for (const env of ['staging', 'test', 'production']) {
      const r = await request(env);
      expect(r.status, env).toBe(200);
      expect(r.body.devCode, env).toBeUndefined();
    }
  });

  it('is returned only in local development', async () => {
    const r = await request('development');
    expect(r.status).toBe(200);
    expect(r.body.devCode).toMatch(/^\d{6}$/);
  });

  it('says so when the CRM cannot send e-mail at all (live, no SMTP server set up)', async () => {
    const t = await setup({ APP_ENV: 'production', INTEGRATION_MODE: 'auto' } as any);
    await t.setCfg((cfg: any) => { cfg.mailOut = { ...(cfg.mailOut || {}), smtp: {} }; });
    const r = await t.call('POST', '/api/v1/auth/forgot-password/request', { body: { email: USERS.admin } });
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/not set up/);
  });

  it('records a failed send and alerts the System Administrators, without telling the requester', async () => {
    const t = await setup({ APP_ENV: 'production', INTEGRATION_MODE: 'auto' } as any);
    // settings look complete, but no password is stored, so the send fails
    await t.setCfg((cfg: any) => {
      cfg.mailOut = { ...(cfg.mailOut || {}), smtp: { host: 'smtp.gmail.com', port: 465, security: 'ssl', user: 'communications@laboffuture.com', passSet: true, from: 'communications@laboffuture.com' } };
    });
    const r = await t.call('POST', '/api/v1/auth/forgot-password/request', { body: { email: USERS.admin } });
    expect(r.status).toBe(200);
    expect(r.body.message).toMatch(/spam folder/);
    const audit = await t.sql<any>("SELECT data FROM docs WHERE type='audit' AND json_extract(data,'$.det') LIKE 'Password reset code could not be e-mailed%'");
    expect(audit).toHaveLength(1);
    const n = await t.sql<any>("SELECT data FROM docs WHERE type='notification' AND json_extract(data,'$.text') LIKE 'Password reset code could not be e-mailed%'");
    expect(JSON.parse(n[0].data).roles).toEqual(['System Administrator']);
  });
});
