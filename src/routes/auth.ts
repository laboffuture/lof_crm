import { Hono } from 'hono';
import { hashPassword, verifyPassword, sha256Hex } from '../lib/crypto';
import { requireAuth, loadUser, mfaRequiredFor, type AppEnv } from '../lib/auth';
import { Repo, nowIso } from '../lib/db';
import { allow, clientIp } from '../lib/ratelimit';
import {
  createSession,
  sessionCookie,
  clearCookie,
  revokeAll,
  revokeSession,
  setStage,
  readToken,
  loadSession,
  sessionAlive,
  type Stage,
} from '../lib/session';
import { newTotpSecret, otpauthUri, verifyTotp, encryptSecret, decryptSecret } from '../lib/totp';
import { addAudit, notify } from '../domain/core';
import { smtpMissing } from '../integrations/base';
import { HttpError } from '../types';
import type { Env } from '../types';
import { sendEmail } from '../integrations/gcal-email';

export const auth = new Hono<AppEnv>();

const MAX_FAILS = 5,
  LOCK_MIN = 5;
const GENERIC = 'Incorrect e-mail or password, or the account is temporarily locked';
const COMMON = ['password', 'welcome', 'qwerty', 'letmein', 'admin', 'labofuture', 'changeme', '123456', 'iloveyou'];

/** ≥ 10 characters, at least 3 of: lower, upper, digit, symbol; not built on the e-mail name or a common word. */
export function passwordProblem(pw: string, email = ''): string | null {
  if (typeof pw !== 'string' || pw.length < 10 || pw.length > 128) return 'Use 10 to 128 characters';
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (classes < 3) return 'Use at least three of: lower-case, upper-case, digits, symbols';
  const lower = pw.toLowerCase();
  const local = email.split('@')[0].toLowerCase();
  if (local.length >= 4 && lower.includes(local)) return 'Do not include your e-mail name in the password';
  if (COMMON.some((w) => lower.includes(w))) return 'Avoid common words such as "password" or "welcome"';
  return null;
}

const audit = (env: Env, by: string, act: string, det: string) =>
  addAudit(new Repo(env.DB, by), act, 'Session', det, by);
const browser = (c: any) => c.req.header('x-lof-csrf') === '1'; // the CRM screens; API clients get the token in the body

function startStage(env: Env, row: any, role: string): Stage {
  if (row.must_change) return 'password_change';
  if (mfaRequiredFor(env, role) && !row.mfa_enabled) return 'mfa_setup';
  return 'full';
}

auth.post('/login', async (c) => {
  // Only JSON bodies (no cross-site HTML form posts), and a browser Origin must be this app
  if (!(c.req.header('content-type') || '').toLowerCase().startsWith('application/json'))
    throw new HttpError(415, 'Send the sign-in as JSON');
  // Sec-Fetch-Site is set by the browser itself (pages cannot forge it). Some reverse proxies (OpenLiteSpeed) repeat
  // the Origin header, which arrives joined as "a, a" – accepted only when every copy is this app.
  const origin = c.req.header('origin');
  const sameOrigin = c.req.header('sec-fetch-site') === 'same-origin';
  const allowed = [new URL(c.env.APP_BASE_URL).origin, new URL(c.req.url).origin];
  if (origin && !sameOrigin && !origin.split(',').every((o) => allowed.includes(o.trim()))) {
    console.warn(`login refused: origin ${origin} is not ${new URL(c.env.APP_BASE_URL).origin}`);
    throw new HttpError(403, 'Sign-in from another site is not allowed');
  }
  const body = await c.req.json<{ email?: string; password?: string; code?: string }>().catch(() => ({}) as any);
  const email = String(body.email || '')
    .trim()
    .toLowerCase();
  if (!email || !body.password) throw new HttpError(400, 'E-mail and password are required');
  const ip = clientIp(c.req.raw);
  if (!(await allow(c.env, 'login-ip:' + ip, 30, 300)) || !(await allow(c.env, 'login-email:' + email, 10, 300))) {
    throw new HttpError(429, 'Too many sign-in attempts – wait 5 minutes and try again');
  }
  const row = await c.env.DB.prepare('SELECT * FROM staff_auth WHERE email=?').bind(email).first<any>();
  if (!row) {
    await verifyPassword(body.password, 'pbkdf2_sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAA');
    throw new HttpError(401, GENERIC);
  }
  if (row.locked_until && row.locked_until > nowIso()) throw new HttpError(401, GENERIC);
  const fail = async (why: string) => {
    const fails = row.failed_count + 1;
    const lock = fails >= MAX_FAILS ? new Date(Date.now() + LOCK_MIN * 6e4).toISOString() : null;
    await c.env.DB.prepare('UPDATE staff_auth SET failed_count=?, locked_until=? WHERE staff_id=?')
      .bind(lock ? 0 : fails, lock, row.staff_id)
      .run();
    await audit(
      c.env,
      row.staff_id,
      'Access',
      `Sign-in failed (${why}) from ${ip}${lock ? ` – account locked for ${LOCK_MIN} minutes` : ''}`,
    );
  };
  if (!(await verifyPassword(body.password, row.password_hash))) {
    await fail('password');
    throw new HttpError(401, GENERIC);
  }

  if (row.mfa_enabled) {
    if (!body.code) return c.json({ mfaRequired: true });
    const secret = await decryptSecret(row.mfa_secret, c.env.JWT_SECRET);
    const step = await verifyTotp(secret, body.code, row.mfa_last_step || 0);
    if (!step) {
      await fail('verification code');
      throw new HttpError(401, 'The verification code is not valid – use the current code from your authenticator app');
    }
    await c.env.DB.prepare('UPDATE staff_auth SET mfa_last_step=? WHERE staff_id=?').bind(step, row.staff_id).run();
  }

  const repo = new Repo(c.env.DB);
  const user = await loadUser(repo, row.staff_id);
  if (!user) throw new HttpError(403, 'Your access is disabled – contact the System Administrator');
  await c.env.DB.prepare('UPDATE staff_auth SET failed_count=0, locked_until=NULL, last_login_at=? WHERE staff_id=?')
    .bind(nowIso(), row.staff_id)
    .run();
  const stage = startStage(c.env, row, user.role);
  const token = await createSession(c.env, user.id, stage, c.req.raw);
  await audit(c.env, user.name, 'Access', `Signed in from ${ip}${row.mfa_enabled ? ' (two-step verified)' : ''}`);
  c.header('set-cookie', sessionCookie(c.env, token));
  return c.json({
    user,
    stage,
    mustChangePassword: stage === 'password_change',
    mfaSetupRequired: stage === 'mfa_setup',
    ...(browser(c) ? {} : { token }),
  });
});

// ---------------------------------------------------------------- self-service password reset
auth.post('/forgot-password/request', async (c) => {
  const body = await c.req.json<{ email?: string }>().catch(() => ({}) as any);
  const email = String(body.email || '')
    .trim()
    .toLowerCase();
  if (!email || !email.includes('@')) throw new HttpError(400, 'A valid work e-mail address is required');

  const ip = clientIp(c.req.raw);
  if (!(await allow(c.env, 'forgot-ip:' + ip, 15, 900)) || !(await allow(c.env, 'forgot-email:' + email, 5, 900))) {
    throw new HttpError(429, 'Too many reset requests – please wait 15 minutes before trying again');
  }

  // The code goes out through Configuration → Email Outgoing. If that is not set up, say so instead of pretending a
  // code was sent (this is about the CRM, not the account, so it gives nothing away about who has a login).
  const live = (c.env.INTEGRATION_MODE || 'auto') !== 'mock';
  if (live) {
    const cfgRow = await c.env.DB.prepare("SELECT data FROM settings WHERE key='cfg'").first<{ data: string }>();
    const missing = smtpMissing(cfgRow ? JSON.parse(cfgRow.data) : {});
    if (missing.length) {
      throw new HttpError(503, 'Password reset e-mails are not set up yet in this CRM. Ask a System Administrator to reset your password (Settings → Staff & Users).');
    }
  }

  const row = await c.env.DB.prepare('SELECT staff_id FROM staff_auth WHERE email=?')
    .bind(email)
    .first<{ staff_id: string }>();

  let devCode: string | undefined = undefined;
  if (row) {
    // Generate secure 6-digit numeric OTP code
    const rawNum = (crypto.getRandomValues(new Uint32Array(1))[0] % 900000) + 100000;
    const code = String(rawNum);
    const codeHash = await sha256Hex(code);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    const record = {
      staff_id: row.staff_id,
      email,
      code_hash: codeHash,
      expires_at: expiresAt,
      attempts: 0,
    };

    await c.env.DB.prepare(
      `
      INSERT OR REPLACE INTO docs (type, id, data, at, updated_by)
      VALUES ('pw_reset', ?, ?, ?, 'system')
    `,
    )
      .bind(email, JSON.stringify(record), nowIso())
      .run();

    try {
      const mode = (c.env.INTEGRATION_MODE || 'auto') === 'mock' ? 'mock' : 'live';
      await sendEmail(
        { env: c.env, mode, isTest: false },
        {
          to: email,
          subject: 'Lab of Future CRM – Password Reset Code',
          text: `Hello,\n\nA password reset request was received for your Lab of Future CRM account.\n\nYour 6-digit verification code is: ${code}\n\nThis code is valid for 15 minutes. If you did not request this reset, you can safely ignore this email.\n\nLab of Future Security Team`,
          ref: 'pw-reset-' + row.staff_id,
        },
      );
    } catch (e: any) {
      // Not shown to the person asking (that would reveal the account exists); recorded and sent to the administrators
      const why = String(e?.message || e).slice(0, 300);
      console.warn('Could not send password reset email:', why);
      await audit(c.env, row.staff_id, 'Access', `Password reset code could not be e-mailed to ${email}: ${why}`);
      await notify(new Repo(c.env.DB, 'system'), {
        type: 'none', sev: 'crit',
        text: `Password reset code could not be e-mailed to ${email} – check Settings → Email Outgoing (${why})`,
        route: { page: 'settings' }, roles: ['System Administrator'],
      }).catch(() => undefined);
    }

    await audit(c.env, row.staff_id, 'Access', `Self-service password reset requested from ${ip}`);

    // Only on a developer's own machine: a deployed UAT/staging copy is public, and showing the code there would let
    // anyone who knows a staff e-mail reset that password.
    if (c.env.APP_ENV === 'development') {
      devCode = code;
    }
  }

  return c.json({
    ok: true,
    message:
      'If that e-mail has a CRM login, a 6-digit code has been sent to it. It can take a minute – check your spam folder too. No code after a few minutes? Ask a System Administrator to reset your password.',
    ...(devCode ? { devCode } : {}),
  });
});

auth.post('/forgot-password/confirm', async (c) => {
  const body = await c.req.json<{ email?: string; code?: string; next?: string }>().catch(() => ({}) as any);
  const email = String(body.email || '')
    .trim()
    .toLowerCase();
  const code = String(body.code || '').trim();
  const next = String(body.next || '');

  if (!email || !code || !next) throw new HttpError(400, 'Email, verification code, and new password are required');

  const ip = clientIp(c.req.raw);
  if (!(await allow(c.env, 'forgot-confirm:' + ip, 20, 900))) {
    throw new HttpError(429, 'Too many verification attempts – wait 15 minutes');
  }

  const doc = await c.env.DB.prepare("SELECT data FROM docs WHERE type='pw_reset' AND id=?")
    .bind(email)
    .first<{ data: string }>();
  if (!doc) {
    throw new HttpError(400, 'Reset request expired or not found. Please request a new code.');
  }

  const record = JSON.parse(doc.data);
  if (record.expires_at < nowIso()) {
    await c.env.DB.prepare("DELETE FROM docs WHERE type='pw_reset' AND id=?").bind(email).run();
    throw new HttpError(400, 'Verification code has expired. Please request a new code.');
  }

  if (record.attempts >= 5) {
    await c.env.DB.prepare("DELETE FROM docs WHERE type='pw_reset' AND id=?").bind(email).run();
    throw new HttpError(429, 'Too many invalid attempts. Please request a new code.');
  }

  const inputHash = await sha256Hex(code);
  if (inputHash !== record.code_hash) {
    record.attempts = (record.attempts || 0) + 1;
    await c.env.DB.prepare("UPDATE docs SET data=? WHERE type='pw_reset' AND id=?")
      .bind(JSON.stringify(record), email)
      .run();
    throw new HttpError(400, 'The verification code is incorrect');
  }

  const problem = passwordProblem(next, email);
  if (problem) throw new HttpError(400, problem);

  const staffAuth = await c.env.DB.prepare('SELECT * FROM staff_auth WHERE staff_id=?')
    .bind(record.staff_id)
    .first<any>();
  if (!staffAuth) throw new HttpError(404, 'User account not found');

  if (await verifyPassword(next, staffAuth.password_hash)) {
    throw new HttpError(400, 'Choose a password you have not used just now');
  }

  const hashed = await hashPassword(next);
  await c.env.DB.prepare(
    `
    UPDATE staff_auth
    SET password_hash=?, must_change=0, failed_count=0, locked_until=NULL, password_changed_at=?
    WHERE staff_id=?
  `,
  )
    .bind(hashed, nowIso(), record.staff_id)
    .run();

  await c.env.DB.prepare("DELETE FROM docs WHERE type='pw_reset' AND id=?").bind(email).run();
  await revokeAll(c.env, record.staff_id);
  await audit(
    c.env,
    staffAuth.staff_id,
    'Access',
    `Password reset completed via self-service from ${ip}; all sessions revoked`,
  );

  return c.json({
    ok: true,
    message: 'Your password has been reset successfully. Please sign in with your new password.',
  });
});

auth.post('/logout', requireAuth, async (c) => {
  await revokeSession(c.env, c.get('session').id_hash);
  c.header('set-cookie', clearCookie(c.env));
  return c.json({ ok: true });
});

/** Page start-up check: "not signed in" is a normal answer here, so the browser console shows no 401. */
auth.get('/session', async (c) => {
  const t = readToken(c.env, c.req.raw);
  const s = t ? await loadSession(c.env, t.token) : null;
  const user = s ? await loadUser(new Repo(c.env.DB), s.staff_id) : null;
  return c.json(s && user ? { signedIn: true, stage: s.stage } : { signedIn: false });
});

/** Quiet session check for the browser: always 200, so a signed-out visit or an expired session is not a console error. */
auth.get('/session', async (c) => {
  c.header('cache-control', 'no-store');
  return c.json({ signedIn: await sessionAlive(c.env, readToken(c.env, c.req.raw)?.token) });
});

auth.get('/me', requireAuth, async (c) => {
  const row = await c.env.DB.prepare('SELECT mfa_enabled FROM staff_auth WHERE staff_id=?')
    .bind(c.get('user').id)
    .first<any>();
  return c.json({
    user: c.get('user'),
    stage: c.get('session').stage,
    mfaEnabled: !!row?.mfa_enabled,
    mfaRequired: mfaRequiredFor(c.env, c.get('user').role),
  });
});

auth.post('/change-password', requireAuth, async (c) => {
  const { current, next } = await c.req.json<{ current: string; next: string }>();
  const u = c.get('user');
  if (!(await allow(c.env, 'pwchange:' + u.id, 10, 900)))
    throw new HttpError(429, 'Too many attempts – wait 15 minutes');
  const row = await c.env.DB.prepare('SELECT * FROM staff_auth WHERE staff_id=?').bind(u.id).first<any>();
  if (!row || !(await verifyPassword(current || '', row.password_hash)))
    throw new HttpError(400, 'Current password is incorrect');
  const problem = passwordProblem(next, u.email);
  if (problem) throw new HttpError(400, problem);
  if (await verifyPassword(next, row.password_hash))
    throw new HttpError(400, 'Choose a password you have not used just now');
  await c.env.DB.prepare('UPDATE staff_auth SET password_hash=?, must_change=0, password_changed_at=? WHERE staff_id=?')
    .bind(await hashPassword(next), nowIso(), u.id)
    .run();
  const s = c.get('session');
  await revokeAll(c.env, u.id, s.id_hash); // sign out every other device
  const stage: Stage = mfaRequiredFor(c.env, u.role) && !row.mfa_enabled ? 'mfa_setup' : 'full';
  await setStage(c.env, s.id_hash, stage);
  await audit(c.env, u.name, 'Access', 'Password changed – other sessions signed out');
  return c.json({ ok: true, stage });
});

// ---------------------------------------------------------------- two-step verification (TOTP)
auth.post('/mfa/setup', requireAuth, async (c) => {
  const u = c.get('user');
  const row = await c.env.DB.prepare('SELECT mfa_enabled FROM staff_auth WHERE staff_id=?').bind(u.id).first<any>();
  if (row?.mfa_enabled) throw new HttpError(409, 'Two-step verification is already on');
  const secret = newTotpSecret();
  await c.env.DB.prepare('UPDATE staff_auth SET mfa_secret=?, mfa_last_step=0 WHERE staff_id=?')
    .bind(await encryptSecret(secret, c.env.JWT_SECRET), u.id)
    .run();
  return c.json({ secret, otpauth: otpauthUri(secret, u.email) });
});

auth.post('/mfa/enable', requireAuth, async (c) => {
  const { code } = await c.req.json<{ code: string }>();
  const u = c.get('user');
  if (!(await allow(c.env, 'mfa:' + u.id, 10, 600))) throw new HttpError(429, 'Too many attempts – wait 10 minutes');
  const row = await c.env.DB.prepare('SELECT mfa_secret, mfa_enabled FROM staff_auth WHERE staff_id=?')
    .bind(u.id)
    .first<any>();
  if (!row?.mfa_secret) throw new HttpError(400, 'Start the setup first');
  const step = await verifyTotp(await decryptSecret(row.mfa_secret, c.env.JWT_SECRET), code, 0);
  if (!step) throw new HttpError(400, 'That code is not valid – check the time on your phone and try the current code');
  await c.env.DB.prepare('UPDATE staff_auth SET mfa_enabled=1, mfa_last_step=? WHERE staff_id=?')
    .bind(step, u.id)
    .run();
  const s = c.get('session');
  if (s.stage === 'mfa_setup') await setStage(c.env, s.id_hash, 'full');
  await revokeAll(c.env, u.id, s.id_hash);
  await audit(c.env, u.name, 'Access', 'Two-step verification turned on');
  return c.json({ ok: true, stage: 'full' });
});

auth.post('/mfa/disable', requireAuth, async (c) => {
  const { password, code } = await c.req.json<{ password: string; code: string }>();
  const u = c.get('user');
  if (mfaRequiredFor(c.env, u.role)) throw new HttpError(403, `Two-step verification is required for ${u.role}`);
  if (!(await allow(c.env, 'mfa:' + u.id, 10, 600))) throw new HttpError(429, 'Too many attempts – wait 10 minutes');
  const row = await c.env.DB.prepare('SELECT * FROM staff_auth WHERE staff_id=?').bind(u.id).first<any>();
  const BAD = 'Password or verification code is incorrect';
  if (!row?.mfa_enabled) throw new HttpError(400, 'Two-step verification is not on');
  const pwOk = await verifyPassword(password || '', row.password_hash);
  const step = await decryptSecret(row.mfa_secret || '', c.env.JWT_SECRET)
    .then((sec) => verifyTotp(sec, code, row.mfa_last_step || 0))
    .catch(() => 0);
  if (!pwOk || !step) throw new HttpError(400, BAD);
  await c.env.DB.prepare('UPDATE staff_auth SET mfa_enabled=0, mfa_secret=NULL, mfa_last_step=? WHERE staff_id=?')
    .bind(step, u.id)
    .run();
  await audit(c.env, u.name, 'Access', 'Two-step verification turned off');
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- administration
/** System Administrator: temporary password (and optionally reset two-step verification); signs the user out everywhere. */
auth.post('/reset-password', requireAuth, async (c) => {
  const u = c.get('user');
  if (u.role !== 'System Administrator') throw new HttpError(403, 'Only a System Administrator can reset passwords');
  const { staffId, resetMfa } = await c.req.json<{ staffId: string; resetMfa?: boolean }>();
  if (staffId === u.id) throw new HttpError(400, 'Use Change password for your own account');
  const temp = 'Lof-' + crypto.randomUUID().replace(/-/g, '').slice(0, 10) + '7';
  const r = await c.env.DB.prepare(
    `UPDATE staff_auth SET password_hash=?, must_change=1, failed_count=0, locked_until=NULL${resetMfa ? ', mfa_enabled=0, mfa_secret=NULL' : ''} WHERE staff_id=?`,
  )
    .bind(await hashPassword(temp), staffId)
    .run();
  if (!r.meta.changes) throw new HttpError(404, 'User has no login');
  await revokeAll(c.env, staffId);
  await addAudit(
    c.get('repo'),
    'Access',
    staffId,
    `Password reset by administrator${resetMfa ? ' (two-step verification reset)' : ''}; all sessions signed out`,
  );
  return c.json({ ok: true, temporaryPassword: temp });
});

/** Sign a user out of every device (System Administrator). */
auth.post('/revoke-sessions', requireAuth, async (c) => {
  if (c.get('user').role !== 'System Administrator')
    throw new HttpError(403, 'Only a System Administrator can do this');
  const { staffId } = await c.req.json<{ staffId: string }>();
  await revokeAll(c.env, staffId);
  await addAudit(c.get('repo'), 'Access', staffId, 'All sessions signed out by administrator');
  return c.json({ ok: true });
});

/** Staging only: System Administrators preview the CRM as another role. Never available in production. */
auth.post('/impersonate', requireAuth, async (c) => {
  const me = c.get('user');
  if (c.env.ALLOW_IMPERSONATION !== 'true' || c.env.APP_ENV === 'production')
    throw new HttpError(403, 'Role preview is disabled in this environment');
  const s = c.get('session');
  const originalId = s.acting_as || me.id;
  const original = await loadUser(new Repo(c.env.DB), originalId);
  if (!original || original.role !== 'System Administrator')
    throw new HttpError(403, 'Only a System Administrator can preview other roles');
  const { staffId } = await c.req.json<{ staffId: string }>();
  const target = await loadUser(new Repo(c.env.DB), staffId);
  if (!target) throw new HttpError(404, 'User not found or disabled');
  await revokeSession(c.env, s.id_hash);
  const token = await createSession(
    c.env,
    target.id,
    'full',
    c.req.raw,
    target.id === originalId ? undefined : originalId,
  );
  await addAudit(c.get('repo'), 'Access', 'Session', `${original.name} previewing as ${target.name} (${target.role})`);
  c.header('set-cookie', sessionCookie(c.env, token));
  return c.json({ user: target, ...(browser(c) ? {} : { token }) });
});

export { sha256Hex };
