// Builds the branch-scoped CRM state the screens run on (same shape as the approved prototype).
import { Repo } from '../lib/db';
import { branchIdEditable } from '../domain/branch-rename';
import { oppLinksAllowed } from '../domain/workflows';
import { can, inList } from '../lib/auth';
import type { Env, User } from '../types';
import { ACTIVE_INTEGRATIONS, modeFor, missingSecrets } from '../integrations/base';
import { gupshupTemplateIds } from '../integrations/gupshup';
import { cfgDefaults } from '../domain/terms';
import { DEFAULT_EMAIL_TEMPLATES, EMAIL_PLACEHOLDERS, EMAIL_TPL_CATEGORIES } from '../domain/email-templates';
import { MAIL_IN_DEFAULTS, MAIL_OUT_DEFAULTS } from '../domain/mail';
import { mailAutoSettings } from '../domain/mail-send';
import { SMTP_DEFAULTS } from '../integrations/smtp';
import { sandboxLmsRecords, sandboxPaymentRecords } from '../domain/easebuzz-payments';
import { uatCheckoutBranches } from '../domain/uat-policy';
import { leadScopeSql } from '../lib/auth';

const rows = async (env: Env, sql: string, binds: unknown[]) =>
  ((await env.DB.prepare(sql).bind(...binds).all<{ data: string }>()).results || []).map((r) => JSON.parse(r.data));

export async function bootstrap(env: Env, repo: Repo, user: User, perms: any) {
  const sc = user.scope;
  // Test records are visible to System Administrators only (Testing console); everyone else sees business data
  const T = user.role === 'System Administrator' ? '' : ' AND is_test=0';
  const S = inList(sc);
  const newest = 'ORDER BY created_at DESC, rowid DESC';
  const oldest = 'ORDER BY created_at ASC, rowid ASC';
  const leadScope = leadScopeSql(user);
  const leadIds = `SELECT id FROM docs WHERE type='lead'${T} AND ${leadScope}`;
  const stuIds = `SELECT id FROM docs WHERE type='student'${T} AND (branch IN (${S}) OR id IN (SELECT ref1 FROM docs WHERE type='enrollment'${T} AND branch IN (${S})))`;
  const enrIds = `SELECT id FROM docs WHERE type='enrollment'${T} AND ref1 IN (${stuIds})`;

  const [branches, programs, fees, discounts, staff] = await Promise.all(['branch', 'program', 'fee', 'discount', 'staff'].map((t) => rows(env, `SELECT data FROM docs WHERE type=? ${oldest}`, [t])));
  const [cfg, permsDoc, scope, fx, hist] = await Promise.all(['cfg', 'perms', 'scope', 'fx', 'hist'].map((k) => repo.setting(k)));

  // The accounts team works only in the Accounts view (its own API): no leads, students or enrolments in the browser
  // The B2B sales team works only in the B2B screens (their own API) – no families' data either
  const acct = ['Accounts', 'B2B Sales Head', 'B2B Sales Executive'].includes(user.role);
  const leads = acct ? [] : await rows(env, `SELECT data FROM docs WHERE type='lead'${T} AND ${leadScope} ${newest}`, sc);
  const opps = acct ? [] : await rows(env, `SELECT data FROM docs WHERE type='opp'${T} AND branch IN (${S}) ${newest}`, sc);
  const tasks = acct ? [] : await rows(env, `SELECT data FROM docs WHERE type='task'${T} AND ref1 IN (${leadIds}) ${oldest}`, sc);
  const calls = acct ? [] : await rows(env, `SELECT data FROM docs WHERE type='call'${T} AND ref1 IN (${leadIds}) ORDER BY at DESC`, sc);
  const comms = acct ? [] : await rows(env, `SELECT data FROM docs WHERE type='comm'${T} AND ref1 IN (${leadIds}) ${oldest}`, sc);
  const students = acct ? [] : await rows(env, `SELECT data FROM docs WHERE type='student'${T} AND id IN (${stuIds}) ${oldest}`, [...sc, ...sc]);
  const enr = acct ? [] : await rows(env, `SELECT data FROM docs WHERE type='enrollment'${T} AND ref1 IN (${stuIds}) ${oldest}`, [...sc, ...sc]);
  const viewPayments = !acct && can(perms, user, 'payments', 'V');
  const [pay, checkoutPayments, checkoutLms] = await Promise.all([
    viewPayments ? rows(env, `SELECT data FROM docs WHERE type='payment'${T} AND ref2 IN (${stuIds}) ${oldest}`, [...sc, ...sc]) : [],
    !acct && (viewPayments || can(perms, user, 'payments', 'C')) ? sandboxPaymentRecords(env, sc) : [],
    !acct && can(perms, user, 'enrollments', 'V') ? sandboxLmsRecords(env, sc) : [],
  ]);
  const ms = acct ? [] : await rows(env, `SELECT data FROM docs WHERE type='moodle_sync'${T} AND ref1 IN (${enrIds}) ${oldest}`, [...sc, ...sc]);
  // Older API-created enrolments can have an outbox entry without the browser's ms pointer.
  // Expose their actual purchase status in the enrolment list without changing stored history.
  const purchaseCalls = new Map(ms.filter((m: any) => m.op !== 'cancel').map((m: any) => [m.enr, m.id]));
  for (const e of enr) if (!e.ms && purchaseCalls.has(e.id)) e.ms = purchaseCalls.get(e.id);
  const refunds = acct ? [] : await rows(env, `SELECT data FROM docs WHERE type='refund'${T} AND ref1 IN (${enrIds}) ${oldest}`, [...sc, ...sc]);
  const approvals = acct ? [] : await rows(env,
    `SELECT data FROM docs WHERE type='approval'${T} AND (branch IN (${S}) OR owner=? OR json_extract(data,'$.payload.to') IN (${S})) ${newest}`, [...sc, user.id, ...sc]);
  const notifs = await rows(env, `SELECT data FROM docs WHERE type='notification'${T} AND (branch IS NULL OR branch IN (${S})) AND (json_type(data,'$.to') IS NULL OR EXISTS (SELECT 1 FROM json_each(docs.data,'$.to') WHERE value=?)) ORDER BY at DESC LIMIT 300`, [...sc, user.id]);
  const audit = can(perms, user, 'audit_logs', 'V')
    ? await rows(env, `SELECT data FROM docs WHERE type='audit' ORDER BY at DESC, rowid DESC LIMIT 1000`, [])
    : await rows(env, `SELECT data FROM docs WHERE type='audit' AND (ref1 IN (${leadIds}) OR json_extract(data,'$.by')=?) ORDER BY at DESC LIMIT 500`, [...sc, user.name]);

  const seq = await repo.peekAll();
  const integrations = Object.fromEntries(ACTIVE_INTEGRATIONS.map((k) => [k, modeFor(env, cfg, k)]));
  let gupshupTemplates: Record<string, string> = {};
  try { gupshupTemplates = gupshupTemplateIds(env.GUPSHUP_TEMPLATE_IDS); } catch {
    // A malformed mapping is reported by the Gupshup integration check.
  }

  // Staff contact details only for configuration roles (everyone else needs names and roles)
  const staffOut = can(perms, user, 'configuration', 'V') ? staff : staff.map((x: any) => (x.id === user.id ? x : { ...x, email: '', mobile: '' }));
  const cfgOut = structuredClone(cfg);
  if (cfgOut?.integ?.moodle) cfgOut.integ.moodle.token = '';
  // Settings added after go-live: show defaults until an administrator saves them
  const def = cfgDefaults(programs, branches);
  for (const k of ['targets', 'payTerms', 'payTermDefault', 'refund', 'lms'] as const) if (cfgOut[k] === undefined) cfgOut[k] = def[k];
  if (cfgOut.emailTpls === undefined) cfgOut.emailTpls = structuredClone(DEFAULT_EMAIL_TEMPLATES);
  cfgOut.mailOut = { ...MAIL_OUT_DEFAULTS, ...(cfgOut.mailOut || {}) };
  cfgOut.mailOut.smtp = can(perms, user, 'configuration', 'V') ? { ...SMTP_DEFAULTS, ...(cfgOut.mailOut.smtp || {}) } : undefined; // never the password
  cfgOut.mailIn = { ...structuredClone(MAIL_IN_DEFAULTS), ...(cfgOut.mailIn || {}) };
  cfgOut.mailAuto = mailAutoSettings(cfgOut);
  cfgOut.lms.packages ||= {};
  cfgOut.integ = cfgOut.integ || {};
  if (!cfgOut.integ.lms) cfgOut.integ.lms = def.lmsInteg;
  cfgOut.integ.pay ||= { on: false };
  cfgOut.integ.pay.provider = 'Easebuzz';
  cfgOut.integ.pay.mode = env.EASEBUZZ_ENV === 'prod' ? 'Production' : 'Test';
  cfgOut.integ.pay.webhook = env.APP_BASE_URL.replace(/\/+$/, '') + '/webhooks/easebuzz';
  for (const p of programs) if (!cfgOut.lms.programmes[p.id]) cfgOut.lms.programmes[p.id] = { track: '', credits: [] };
  // Counsellors see their own targets only
  if (user.role === 'Counsellor') cfgOut.targets = (cfgOut.targets || []).filter((t: any) => t.c === user.id);

  const response = {
    me: user,
    server: { env: env.APP_ENV, now: new Date().toISOString(), impersonation: env.ALLOW_IMPERSONATION === 'true', branchIdEdit: branchIdEditable(env) && user.role === 'System Administrator', integrations, lmsSecrets: missingSecrets(env, 'lms').length === 0,
      payments: { provider: 'easebuzz', inrProvider: 'easebuzz', supportedCurrencies: ['INR'], easebuzzSandbox: env.EASEBUZZ_ENV !== 'prod', oppLinks: oppLinksAllowed(env) },
      emailTemplates: { categories: EMAIL_TPL_CATEGORIES, placeholders: EMAIL_PLACEHOLDERS }, gupshupTemplates },
    data: { branches, programs, fees, discounts, staff: staffOut, cfg: cfgOut, perms: permsDoc, scope, fx, hist, leads, opps, tasks, calls, comms, students, enr, pay, checkoutPayments, checkoutLms, ms, refunds, approvals, notifs, audit },
    seq,
  };
  const checkoutBranches = user.role === 'System Administrator' ? uatCheckoutBranches(env, cfg, branches) : [];
  return {
    ...response,
    server: {
      ...response.server,
      payments: { ...response.server.payments, uatCheckoutBranches: checkoutBranches },
    },
  };
}
