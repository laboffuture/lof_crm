// GET /auth/session lets the browser check its session without a 401 in the console: always 200, signedIn true/false.
import { describe, it, expect } from 'vitest';
import { setup, USERS } from '../helpers/app';

describe('quiet session check', () => {
  it('answers 200 with signedIn false when there is no session', async () => {
    const t = await setup();
    const r = await t.call('GET', '/api/v1/auth/session');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ signedIn: false });
  });

  it('answers signedIn true for a valid session and false after sign-out', async () => {
    const t = await setup();
    const token = await t.login(USERS.admin);
    const on = await t.call('GET', '/api/v1/auth/session', { token });
    expect(on.status).toBe(200);
    expect(on.body.signedIn).toBe(true);
    await t.call('POST', '/api/v1/auth/logout', { token, headers: { 'x-lof-csrf': '1' } });
    const off = await t.call('GET', '/api/v1/auth/session', { token });
    expect(off.status).toBe(200);
    expect(off.body.signedIn).toBe(false);
  });
});
