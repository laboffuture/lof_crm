// Integration-backed workflows: LMS enrol/cancel calls, outbound messages, ERPNext push, calendar, payment links.
import { Repo, nowIso } from '../lib/db';
import type { Env, Job, User } from '../types';
import { HttpError } from '../types';
import { applySync, type Change } from '../sync/sync';
import { can, loadUser } from '../lib/auth';
import { modeFor, enabledInConfig, writeLog } from '../integrations/base';
import * as lms from '../integrations/lms';
import { lmsEnrolPayload, lmsParentDetails } from './terms';
import * as wa from '../integrations/whatsapp';
import { gupshupTemplateIds, sendGupshupTemplate } from '../integrations/gupshup';
import * as erp from '../integrations/erpnext';
import { calendarInsert } from '../integrations/gcal-email';
import { deliverEmail } from './mail';
import { loadBillingDoc, invoicePdf, receiptPdf, paymentEmailHtml, docFileNames } from './billing-docs';
import type { MailAttachment } from '../integrations/smtp';
import { tplAttachments } from './email-tpl-files';
import { gatewayFor, telrCreate, razorpayCancel, type LinkInput } from '../integrations/payments';
import { assertEasebuzzCurrency, easebuzzCreate, easebuzzEnvironment, easebuzzSetup } from '../integrations/easebuzz';
import { addAudit, addEv, dayKey, fmtDT, money, notify, recordPayment, r2, templateParams } from './core';
import { ID_FORMAT } from '../lib/indexing';

import {
  activatePaidLms,
  checkLmsCreditOverlap,
  LMS_CONTRACT,
  lmsPayloadProblems,
  lmsPaymentReady,
  prepareLmsOrder,
  validateLmsCodes,
} from './lms-orders';
import { isUatEnrollment } from './uat-policy';
import { sandboxIdentity, sandboxOrder } from './sandbox-checkout';

const testFlags = (repo: Repo) => repo.setting<any>('test_flags');

// ---------------- LMS (enrol / cancel calls) ----------------
export async function processSync(env: Env, repo: Repo, syncId: string, options: { queued?: boolean } = {}) {
  const m = await repo.get<any>('moodle_sync', syncId);
  if (!m || ['Success', 'Closed', 'Warnings'].includes(m.status) || (options.queued && m.status !== 'Pending'))
    return m;
  // Queue jobs get a fresh System repository. Keep notifications/audit for test calls
  // in the test namespace as well, without changing the caller's repository scope.
  if (m.test && !repo.isTest) repo = new Repo(repo.db, repo.actor, true);
  const cfg = await repo.setting<any>('cfg');
  const isTest = repo.isTest || !!m.test;
  const lc: lms.LmsCtx = { env, mode: modeFor(env, cfg, 'lms', isTest), isTest, flags: await testFlags(repo) };
  const s = await repo.get<any>('student', m.stu);
  const e = await repo.get<any>('enrollment', m.enr);
  const op = m.op === 'cancel' ? 'cancel' : 'enrol';
  const tag = lc.mode === 'mock' ? ' (mock)' : '';
  m.hist ||= [];
  const hold = async (status: string, message: string) => {
    const at = nowIso();
    await env.DB.prepare(
      "UPDATE docs SET status=?, data=json_insert(json_set(data,'$.status',?,'$.err',?,'$.last',?),'$.hist[#]',json(?)) WHERE type='moodle_sync' AND id=? AND status=? AND status NOT IN ('Processing','Success','Closed','Warnings')",
    )
      .bind(status, status, message, at, JSON.stringify({ at, s: status, msg: message }), m.id, m.status)
      .run();
    return repo.get<any>('moodle_sync', m.id);
  };
  if (!s || !e) return hold('Retry Required', 'Student or enrolment record missing');
  if (e.uatFlow && (!isUatEnrollment(env, e) || lc.mode !== 'live'))
    return hold(
      'Awaiting Setup',
      'Full-flow test delivery requires the supplied UAT LMS endpoint, enabled LMS and sandbox environment.',
    );
  if (op === 'enrol' && e.status === 'Withdrawn') return hold('Closed', 'Not sent – the enrolment was withdrawn');
  if (op === 'enrol' && !lmsPaymentReady(e))
    return hold('Awaiting Payment', 'Waiting for payment of the first scheduled amount');
  // Business orders must reach Moodle in local/UAT environments too. Only explicit
  // Testing Console records and the automated test environment may simulate delivery.
  if (env.APP_ENV !== 'test' && !isTest && lc.mode !== 'live')
    return hold(
      'Awaiting Setup',
      'Not sent – enable LMS, set INTEGRATION_MODE=auto and configure LMS_URL / LMS_TOKEN; business orders cannot be simulated',
    );
  if (
    lc.mode === 'live' &&
    op === 'enrol' &&
    !m.payload &&
    !e.lmsAccess &&
    (!cfg.lms?.confirmed || !cfg.lms?.packages?.[e.prog]?.[e.pkg])
  )
    return hold('Awaiting Setup', 'Not sent – confirm the exact LMS package mapping and branch codes with LOF');
  // Claim atomically. Queue redelivery and simultaneous retries must not issue overlapping calls.
  // A redelivered queue job may only claim Pending. Failed calls must first be
  // requeued by the timed scheduler or a staff retry, including after retryMax.
  const queuedOnly = options.queued ? " AND status='Pending'" : '';
  const activeOrder =
    op === 'enrol'
      ? " AND EXISTS (SELECT 1 FROM docs e WHERE e.type='enrollment' AND e.id=docs.ref1 AND e.status<>'Withdrawn')"
      : '';
  const claim = await env.DB.prepare(
    "UPDATE docs SET status='Processing', data=json_set(data,'$.status','Processing','$.processingAt',?) WHERE type='moodle_sync' AND id=? AND status NOT IN ('Processing','Success','Closed','Warnings')" +
      queuedOnly +
      activeOrder,
  )
    .bind(nowIso(), m.id)
    .run();
  if (!claim.meta.changes) return repo.get<any>('moodle_sync', m.id);
  const neverAttempted = !m.requestUrl && !m.response;
  m.status = 'Processing';
  m.processingAt = nowIso();
  m.attempts = (m.attempts || 0) + 1;
  delete m.lastErrorCode;
  m.hist.push({ at: m.processingAt, s: 'Processing', msg: `${op} call, attempt ${m.attempts}${tag}` });
  await repo.put('moodle_sync', m);
  try {
    let result: lms.Receipt;
    if (op === 'cancel') {
      const purchases = (await repo.many<any>('moodle_sync', 'ref1=?', [e.id])).filter((call) => call.op !== 'cancel');
      if (purchases.some((call) => call.status === 'Processing'))
        throw new lms.LmsError('Purchase is still processing. Cancellation will retry.', true);
      const endpoint = lms.diagnosticEndpoint(env);
      const confirmed = purchases.some(
        (call) =>
          call.deliveryMode === lc.mode &&
          lms.receivedOrder(call.response) &&
          (!call.payload || call.payload.reference === e.id) &&
          (!call.requestUrl || (endpoint && new URL(call.requestUrl).origin === new URL(endpoint).origin)),
      );
      if (!confirmed) {
        if (purchases.some((call) => call.requestUrl && !call.requestRefused))
          throw new lms.LmsError(
            'Confirm the original purchase receipt with the LMS before retrying this cancellation.',
          );
        m.status = 'Closed';
        m.err = 'Cancellation skipped because the LMS did not receive the original purchase.';
        m.last = nowIso();
        m.hist.push({ at: m.last, s: m.status, msg: m.err });
        return repo.put('moodle_sync', m);
      }
      m.requestUrl = lc.mode === 'live' ? lms.diagnosticEndpoint(env) : null;
      await repo.put('moodle_sync', m);
      result = await lms.cancel(lc, e.id, m.id, m.reason);
    } else {
      const identity = e.sandboxSource ? sandboxIdentity(e) : s;
      let payload: lms.Purchase = m.payload;
      if (!payload) {
        const [program, fee] = await Promise.all([
          repo.get('program', e.prog),
          e.feeId ? repo.get<{ courseId?: string }>('fee', e.feeId) : null,
        ]);
        payload = lmsEnrolPayload(e, identity, program, cfg.lms, {
          programmeCode: program?.code,
          courseId: fee?.courseId,
        });
      } else if (neverAttempted) {
        payload = { ...payload, ...lmsParentDetails(identity) };
      }
      if ((!m.payload || neverAttempted) && payload.parent_email && !payload.parent_id)
        throw new lms.LmsError(
          'Verify the parent or guardian on the student profile before sending this enrolment to LMS.',
          false,
          'localvalidation',
        );
      const problems = lmsPayloadProblems(payload, e, identity);
      if (problems.length)
        throw new lms.LmsError('Not sent – missing or invalid ' + problems.join(', '), false, 'localvalidation');
      if (lc.mode === 'live' && !m.payload) {
        await checkLmsCreditOverlap(repo, payload);
        await validateLmsCodes(lc, payload);
      }
      // Freeze before the first network attempt. A timeout may mean LMS already received it.
      m.payload = payload;
      m.cid = payload.items[0]?.track || payload.skillslabs[0]?.program || '';
      m.credits = payload.items.flatMap((x) => x.credits);
      m.requestUrl = lc.mode === 'live' ? lms.diagnosticEndpoint(env) : null;
      delete m.requestRefused;
      await repo.put('moodle_sync', m);
      result = await lms.enrol(lc, payload, m.id);
    }
    m.response = result;
    m.deliveryMode = lc.mode;
    m.warnings = result.warnings || [];
    if (op === 'cancel' && result.purchaseknown === false)
      m.warnings.push({
        item: 'reference',
        message: 'LMS has not received this purchase reference. Check it with LOF.',
      });
    m.status = m.warnings.length ? 'Warnings' : 'Success';
    m.err = m.warnings.map((w: any) => `${w.item ? w.item + ': ' : ''}${w.message}`).join('; ');
    m.last = nowIso();
    const msg = m.warnings.length
      ? `Received with warnings: ${m.err}`
      : `${result.duplicate ? 'Duplicate reference acknowledged' : 'LMS received ' + op + ' reference ' + e.id}; LMS staff processing/access verification is separate${tag}`;
    m.hist.push({ at: m.last, s: m.status, msg });
    await repo.put('moodle_sync', m);
    await notify(repo, {
      type: 'moodle',
      sev: m.warnings.length ? 'warn' : 'ok',
      text: `LMS ${op} ${m.warnings.length ? 'needs review' : 'received'} for ${s.first} ${s.last} (${m.enr})${tag}${m.err ? ': ' + m.err : ''}`,
      route: { page: 'integration' },
      roles: ['Admissions Head', 'System Administrator', 'Centre Administrator'],
      branch: e.branch,
    });
    await addAudit(repo, `LMS ${op} call`, m.id, `${m.status}${tag}`, 'System');
  } catch (err: any) {
    // Moodle explicitly says invalidparameter was not received: corrected data may be rebuilt.
    // For uncertain delivery (timeout/5xx/malformed response), the original snapshot stays frozen.
    if (err instanceof lms.LmsError && err.code === 'invalidparameter' && op === 'enrol') {
      delete m.payload;
      m.requestRefused = true;
    }
    const max = cfg.integ?.lms?.retryMax ?? 3;
    m.status = err instanceof lms.LmsError && err.retryable && m.attempts < max ? 'Failed' : 'Retry Required';
    const errorCode = err instanceof lms.LmsError ? err.code : 'internal';
    m.lastErrorCode = [
      'localvalidation',
      'duplicatecredit',
      'transport',
      'invalidresponse',
      'invalidparameter',
      'invalidtoken',
      'refused',
      'internal',
    ].includes(errorCode)
      ? errorCode
      : 'providererror';
    m.err = String(err?.message || err);
    m.last = nowIso();
    m.hist.push({ at: m.last, s: m.status, msg: m.err });
    await repo.put('moodle_sync', m);
    await notify(repo, {
      type: 'moodle',
      sev: 'crit',
      text: `LMS ${op} call failed for ${s.first} ${s.last} (${m.enr}): ${m.err}`,
      route: { page: 'integration' },
      roles: ['Admissions Head', 'System Administrator', 'Centre Administrator'],
      branch: e.branch,
    });
    await addAudit(repo, 'Integration error', m.id, `LMS ${op} call ${m.status}: ${m.err}`, 'System');
  }
  return m;
}

/** Called by gateway settlement after payment is durably recorded. Cron also recovers queued orders. */
export async function sendPaidLms(env: Env, repo: Repo, enrollmentId: string) {
  const e = await repo.get<any>('enrollment', enrollmentId);
  if (!e) return;
  for (const id of await activatePaidLms(repo, e)) {
    if (env.JOBS) await env.JOBS.send({ kind: 'moodle_sync', id });
    else await processSync(env, repo, id);
  }
}

// ---------------- WhatsApp / e-mail ----------------
export async function sendComm(env: Env, repo: Repo, commId: string) {
  const c = await repo.get<any>('comm', commId);
  if (!c || !/^Queued/.test(c.status)) return c;
  const l = await repo.get<any>('lead', c.lead);
  const cfg = await repo.setting<any>('cfg');
  if (!l) return c;
  const isTest = repo.isTest || !!c.test || !!l.test;
  const tpl =
    (cfg.comms || []).find((t: any) => t.id === c.tplId) ||
    (cfg.comms || []).find((t: any) => t.n === c.tpl && t.ch === c.ch);
  if (c.tpl === 'Payment link') c.paymentLinkTo = c.ch === 'WhatsApp' ? l.phone : l.email;
  try {
    if (c.ch === 'WhatsApp') {
      if (cfg.consentReq?.wa && !l.wa) throw new Error('Blocked – no WhatsApp consent');
      const templateIds = tpl ? gupshupTemplateIds(env.GUPSHUP_TEMPLATE_IDS) : {};
      const gupshupId = tpl && Object.hasOwn(templateIds, tpl.id) ? templateIds[tpl.id] : undefined;
      const mode = modeFor(env, cfg, gupshupId ? 'gupshup' : 'whatsapp', isTest);
      let r;
      if (gupshupId) {
        if (/\{\w+\}/.test(tpl.body))
          throw new Error('This Gupshup Gateway API setup supports templates without variables only');
        if (mode === 'live') {
          // A second queue consumer must not submit the same message concurrently.
          const claim = await env.DB.prepare(
            "UPDATE docs SET status='Sending', data=json_set(data,'$.status','Sending','$.waProvider','gupshup') WHERE type='comm' AND id=? AND status=?",
          )
            .bind(c.id, c.status)
            .run();
          if (!claim.meta.changes) return repo.get<any>('comm', c.id);
        }
        c.waProvider = 'gupshup';
        // The template mapped to CRM template T7 has no interactive components.
        r = await sendGupshupTemplate({ env, mode, isTest }, l.phone, gupshupId, c.id, {
          approvedBody: tpl.body,
          interactive: gupshupId !== templateIds.T7,
        });
      } else if (tpl?.waTemplate) {
        const [branch, programs, cslr] = await Promise.all([
          repo.get<any>('branch', l.branch),
          repo.many<any>('program'),
          l.cslr ? repo.get<any>('staff', l.cslr) : null,
        ]);
        const progName = (programs.find((p) => p.id === l.prog) || { name: l.prog }).name;
        const params = templateParams(tpl.body, l, {
          progName,
          branchName: branch?.name || l.branch,
          counsellor: cslr?.name || 'our team',
        });
        r = await wa.sendTemplate(
          { env, mode, isTest },
          l.phone,
          tpl.waTemplate,
          tpl.waLang || env.WHATSAPP_TEMPLATE_LANG || 'en',
          params,
          c.id,
        );
      } else {
        r = await wa.sendText({ env, mode, isTest }, l.phone, c.text, c.id);
      }
      c.waMsgId = r.id;
      c.status = mode === 'live' ? 'Sent' : 'Sent (mock)';
    } else {
      if (cfg.consentReq?.em && !l.em) throw new Error('Blocked – no email consent');
      if (!l.email) throw new Error('No e-mail address on lead');
      const mode = modeFor(env, cfg, 'email', isTest);
      const branch = await repo.get<any>('branch', l.branch);
      const subject = c.subj || tpl?.subject || `Your enquiry at Lab of Future ${branch?.name || ''}`.trim();
      // Attachments of the template the e-mail was made from
      const att = await tplAttachments(env.DB, c.files);
      const r = await deliverEmail(
        env,
        cfg,
        { mode, isTest },
        {
          to: l.email,
          subject,
          text: c.text,
          ref: c.id,
          inReplyTo: c.inReplyTo,
          references: c.refs,
          ...(att.attachments.length ? { attachments: att.attachments } : {}),
        },
      );
      if (att.attachments.length) c.attached = att.attachments.map((a) => a.filename);
      if (att.missing.length) c.notAttached = att.missing; // removed from the template since the e-mail was queued
      c.mailId = r.id;
      c.status = mode === 'live' ? 'Sent' : 'Sent (mock)';
    }
    c.sentAt = nowIso();
  } catch (err: any) {
    c.status = 'Failed – ' + String(err?.message || err).slice(0, 160);
    addEv(l, 'warn', `${c.ch} "${c.tpl}" failed: ${c.status.slice(9)}`);
    await repo.put('lead', l);
  }
  await repo.put('comm', c);
  return c;
}

export async function sendStudentMail(env: Env, repo: Repo, studentId: string, index: number) {
  const s = await repo.get<any>('student', studentId);
  const entry = s?.comm?.[index];
  if (!s || !entry || entry.mailId || !/simulated|Queued/i.test(entry.status)) return;
  const cfg = await repo.setting<any>('cfg');
  const mode = modeFor(env, cfg, 'email', repo.isTest || !!s.test);
  const to = entry.to || (s.parents || [])[0]?.email;
  try {
    if (!to) throw new Error('No parent e-mail');
    // Payment e-mails: the receipt in the e-mail body, invoice and receipt as PDF attachments
    let extra: { html?: string; attachments?: MailAttachment[] } = {};
    if (entry.docs?.payment) {
      try {
        const d = await loadBillingDoc(repo, String(entry.docs.payment));
        if (d) {
          const names = docFileNames(d),
            logo = `${String(env.APP_BASE_URL || '').replace(/\/+$/, '')}/lof-logo.png`;
          extra = {
            html: paymentEmailHtml(entry.text, d, logo),
            attachments: [
              { filename: names.invoice, contentType: 'application/pdf', content: await invoicePdf(d) },
              { filename: names.receipt, contentType: 'application/pdf', content: await receiptPdf(d) },
            ],
          };
        }
      } catch (err: any) {
        console.warn(`invoice/receipt for ${entry.docs.payment} not attached:`, err?.message || err); // the text e-mail still goes out
      }
    }
    // Attachments of the template the e-mail was made from, after any invoice and receipt
    const att = await tplAttachments(env.DB, entry.files);
    if (att.attachments.length) extra = { ...extra, attachments: [...(extra.attachments || []), ...att.attachments] };
    if (att.missing.length) entry.notAttached = att.missing;
    const r = await deliverEmail(
      env,
      cfg,
      { mode, isTest: repo.isTest || !!s.test },
      {
        to,
        subject: entry.subject || `Welcome to Lab of Future – ${s.first} ${s.last} (${s.id})`,
        text: entry.text,
        ref: s.id,
        inReplyTo: entry.inReplyTo,
        references: entry.refs,
        ...extra,
      },
    );
    if (extra.attachments) entry.attached = extra.attachments.map((a) => a.filename);
    entry.mailId = r.id;
    entry.status = mode === 'live' ? 'Sent' : 'Sent (mock)';
  } catch (err: any) {
    entry.status = 'Failed – ' + String(err?.message || err).slice(0, 160);
  }
  await repo.put('student', s);
}

/** Transactional message to the parent on a student record (e.g. a payment link); recorded on the student. */
export async function sendToParent(
  env: Env,
  repo: Repo,
  s: any,
  channel: 'WhatsApp' | 'Email',
  text: string,
  { recordOnStudent = true } = {},
) {
  const cfg = await repo.setting<any>('cfg');
  const parent = (s?.parents || [])[0] || {};
  const entry: any = { at: nowIso(), ch: channel, tpl: 'Payment link', text, status: 'Queued' };
  try {
    if (channel === 'Email') {
      if (!parent.email) throw new Error('No parent e-mail on the student record');
      const mode = modeFor(env, cfg, 'email', !!s.test || repo.isTest);
      const r = await deliverEmail(
        env,
        cfg,
        { mode, isTest: !!s.test },
        { to: parent.email, subject: `Payment link – ${s.first} ${s.last} (${s.id})`, text, ref: s.id },
      );
      entry.mailId = r.id;
      entry.status = mode === 'live' ? 'Sent' : 'Sent (mock)';
    } else {
      if (!parent.mobile) throw new Error('No parent mobile on the student record');
      const mode = modeFor(env, cfg, 'whatsapp', !!s.test || repo.isTest);
      const r = await wa.sendText({ env, mode, isTest: !!s.test }, parent.mobile, text, s.id);
      entry.waMsgId = r.id;
      entry.status = mode === 'live' ? 'Sent' : 'Sent (mock)';
    }
  } catch (err: any) {
    entry.status = 'Failed – ' + String(err?.message || err).slice(0, 160);
  }
  if (recordOnStudent) {
    s.comm = [...(s.comm || []), entry];
    await repo.put('student', s);
  }
  return { ok: !entry.status.startsWith('Failed'), status: entry.status };
}

// ---------------- ERPNext ----------------
export async function pushPaymentToErp(env: Env, repo: Repo, paymentId: string) {
  const p = await repo.get<any>('payment', paymentId);
  if (!p || p.erp?.name) return p;
  const cfg = await repo.setting<any>('cfg');
  const mode = modeFor(env, cfg, 'erpnext', repo.isTest || !!p.test);
  const x: erp.ErpCtx = { env, cfg, mode, isTest: repo.isTest || !!p.test };
  const s = await repo.get<any>('student', p.stu);
  try {
    const parent = (s?.parents || [])[0] || {};
    const customer = await erp.ensureCustomer(
      x,
      { name: parent.name || `${s?.first} ${s?.last}`, phone: parent.mobile, email: parent.email, studentId: p.stu },
      p.id,
    );
    const r = await erp.createPaymentEntry(x, p, customer, s ? `${s.first} ${s.last}` : p.stu);
    p.erp = { name: r.name, at: nowIso(), mode, existing: !!r.existing };
  } catch (err: any) {
    p.erp = { error: String(err?.message || err), at: nowIso(), mode, attempts: (p.erp?.attempts || 0) + 1 };
    await notify(repo, {
      type: 'erp',
      sev: 'warn',
      text: `ERPNext push failed for ${p.rc}: ${p.erp.error}`,
      route: { page: 'payRecords' },
      roles: ['System Administrator', 'Management'],
      branch: p.branch,
    });
  }
  await repo.put('payment', p);
  return p;
}

// ---------------- Google Calendar ----------------
export async function calendarForTask(env: Env, repo: Repo, taskId: string) {
  const t = await repo.get<any>('task', taskId);
  const cfg = await repo.setting<any>('cfg');
  if (!t || t.calEvent || !enabledInConfig(cfg, 'gcal')) return t;
  const l = await repo.get<any>('lead', t.lead);
  const cs = t.cslr ? await repo.get<any>('staff', t.cslr) : null;
  try {
    const r = await calendarInsert(
      { env, mode: modeFor(env, cfg, 'gcal', repo.isTest || !!t.test), isTest: repo.isTest || !!t.test },
      {
        summary: `${t.type}: ${l?.student} (${l?.parent})`,
        description: `Lead ${t.lead} · ${l?.phone} · counsellor ${cs?.name || '—'}\n${t.remarks || ''}`,
        start: t.due,
        minutes: 15,
        taskId: t.id,
      },
    );
    t.calEvent = r.id;
  } catch (err: any) {
    t.calError = String(err?.message || err);
  }
  await repo.put('task', t);
  return t;
}

// ---------------- Payment links ----------------
/** Live links staff share are valid for this long; reminder links stay open until the next reminder replaces them. */
export const LINK_HOURS = 24;
const EASEBUZZ_SANDBOX_CHECKOUT_MINUTES = 15;
/** The address parents get: the CRM's own page, which shows "already paid" / "expired" or forwards to the gateway. */
export const payLinkUrl = (env: Env, id: string) => `${env.APP_BASE_URL.replace(/\/+$/, '')}/webhooks/pay/l/${id}`;
/** True when a link that is still open has run past its validity. */
export const linkExpired = (link: any, now = nowIso()) =>
  link.status === 'created' && !!link.expires_at && link.expires_at < now;

type LinkOptions = { kind?: 'collect' | 'reminder'; createdById?: string };
export async function createPaymentLink(
  env: Env,
  repo: Repo,
  enrId: string,
  amount: number | undefined,
  createdBy: string,
  opts: LinkOptions = {},
) {
  const original = await repo.get<any>('enrollment', enrId);
  if (!original) throw new Error('Enrollment not found');
  if (original.status === 'Withdrawn') throw new Error('Enrollment is withdrawn');
  const outstanding = r2(original.total - original.paid);
  const requested = r2(amount ?? outstanding);
  if (!(requested > 0) || requested > outstanding + 0.005)
    throw new Error(`Amount must be between 0 and the outstanding ${money(outstanding, original.cur)}`);
  const provider = gatewayFor(original.cur, env);
  assertEasebuzzCurrency(original.cur);
  const cfg = await repo.setting<any>('cfg');
  const sandbox = easebuzzEnvironment(env) === 'test';
  const mode = modeFor(env, cfg, provider, repo.isTest || !!original.test);
  if (!sandbox && (repo.isTest || original.test))
    throw new Error('Test enrolments cannot use Easebuzz production payments');
  if (mode !== 'live')
    throw new Error('Enable payments, set INTEGRATION_MODE=auto and configure EASEBUZZ_KEY / EASEBUZZ_SALT');
  const problem = easebuzzSetup(env).problems[0];
  if (problem) throw new Error(problem);
  if (requested < 1) throw new Error('Easebuzz payment amount must be at least INR 1');

  const paymentRepo = sandbox ? new Repo(repo.db, createdBy, true) : repo;
  const e = sandbox && !original.test ? await sandboxOrder(env, paymentRepo, cfg, original) : original;
  const balance = r2(e.total - e.paid);
  const amt = amount === undefined ? Math.min(requested, balance) : requested;
  if (e.status === 'Withdrawn') throw new Error('The sandbox enrolment was withdrawn');
  if (sandbox && balance <= 0) throw new Error('The sandbox enrolment for this order is already paid');
  if (amt > balance + 0.005) throw new Error(`Amount exceeds the sandbox balance (${money(balance, e.cur)})`);
  if (sandbox && e.uatFlow && !isUatEnrollment(env, e))
    throw new Error('This test enrolment requires the configured UAT LMS and Easebuzz sandbox');
  const s = sandbox && e.sandboxSource ? sandboxIdentity(e) : await paymentRepo.get<any>('student', e.stu);
  const parent = (s?.parents || [])[0] || {};
  if (e.lmsContract === LMS_CONTRACT && (!repo.isTest || e.uatFlow)) {
    await prepareLmsOrder(env, paymentRepo, cfg, e, s, await repo.get('program', e.prog), false);
  }
  if (sandbox && (e.sandboxSource || e.uatFlow)) {
    const open = await repo.db
      .prepare(
        "SELECT id,provider_ref,expires_at FROM payment_links WHERE enrollment_id=? AND provider='easebuzz-test' AND status='created' AND (expires_at IS NULL OR expires_at>=?) AND amount=? AND COALESCE(kind,'collect')=? ORDER BY created_at DESC LIMIT 1",
      )
      .bind(e.id, nowIso(), amt, opts.kind || 'collect')
      .first<{ id: string; provider_ref: string; expires_at: string | null }>();
    if (open)
      return {
        id: open.id,
        provider,
        mode,
        sandbox,
        url: payLinkUrl(env, open.id),
        providerRef: open.provider_ref,
        amount: amt,
        currency: e.cur,
        enrollmentId: e.id,
        expiresAt: open.expires_at,
      };
  }
  const program = await repo.get<any>('program', e.prog);
  return makeLink(env, paymentRepo, {
    amount: amt,
    currency: e.cur,
    enrollmentId: e.id,
    sandbox,
    createdBy,
    createdById: opts.createdById,
    kind: opts.kind || 'collect',
    description: `Lab of Future – ${program?.name || e.prog} – ${s?.first || ''} ${s?.last || ''} (${e.id})`,
    customer: {
      name: parent.name || [s?.first, s?.last].filter(Boolean).join(' '),
      email: parent.email,
      phone: parent.mobile,
    },
  });
}

async function makeLink(
  env: Env,
  repo: Repo,
  a: {
    amount: number;
    currency: string;
    enrollmentId: string;
    sandbox: boolean;
    createdBy: string;
    createdById?: string;
    description: string;
    customer: LinkInput['customer'];
    oppId?: string;
    draft?: string;
    draftBy?: string;
    kind: 'collect' | 'opp' | 'reminder' | 'walk-in';
  },
) {
  assertEasebuzzCurrency(a.currency);
  if (a.amount < 1) throw new Error('Easebuzz payment amount must be at least INR 1');
  const provider = gatewayFor(a.currency, env);
  const cfg = await repo.setting<any>('cfg');
  const mode = modeFor(env, cfg, provider, a.sandbox);
  if (mode !== 'live')
    throw new Error('Enable payments, set INTEGRATION_MODE=auto and configure EASEBUZZ_KEY / EASEBUZZ_SALT');
  const problem = easebuzzSetup(env).problems[0];
  if (problem) throw new Error(problem);
  const rand = [...crypto.getRandomValues(new Uint8Array(10))]
    .map((x) => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[x % 31])
    .join('');
  const linkId = (a.sandbox ? 'TST-PL-' : 'PL-') + rand;
  const base = env.APP_BASE_URL.replace(/\/+$/, '');
  const validityMinutes = a.sandbox ? EASEBUZZ_SANDBOX_CHECKOUT_MINUTES : LINK_HOURS * 60;
  const expiresAt = a.kind === 'reminder' ? null : new Date(Date.now() + validityMinutes * 60_000).toISOString();
  const input: LinkInput = {
    linkId,
    amount: a.amount,
    currency: a.currency,
    description: a.description,
    customer: a.customer,
    returnUrl: `${base}/webhooks/pay/return?link=${linkId}`,
    callbackUrl: `${base}/webhooks/${provider}`,
    ...(expiresAt ? { expireBy: Math.floor(Date.parse(expiresAt) / 1000) } : {}),
  };
  const r = await easebuzzCreate({ env, mode, isTest: a.sandbox }, input);
  const savedProvider = a.sandbox ? 'easebuzz-test' : provider;
  await env.DB.prepare(
    'INSERT INTO payment_links (id,provider,provider_ref,enrollment_id,amount,currency,url,status,created_by,is_test,opp_id,draft,draft_by,expires_at,kind,created_by_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  )
    .bind(
      linkId,
      savedProvider,
      r.providerRef,
      a.enrollmentId,
      a.amount,
      a.currency,
      r.url,
      'created',
      a.createdBy,
      repo.isTest ? 1 : 0,
      a.oppId ?? null,
      a.draft ?? null,
      a.draftBy ?? null,
      expiresAt,
      a.kind,
      a.createdById ?? null,
    )
    .run();
  await addAudit(
    repo,
    'Payment link created',
    linkId,
    `${money(a.amount, a.currency)} via ${provider} for ${a.oppId || a.enrollmentId}`,
    a.createdBy,
  );
  return {
    id: linkId,
    provider,
    mode,
    sandbox: a.sandbox,
    url: payLinkUrl(env, linkId),
    providerRef: r.providerRef,
    amount: a.amount,
    currency: a.currency,
    enrollmentId: a.enrollmentId,
    expiresAt,
  };
}

/**
 * Link for an instalment reminder e-mail. It has no time limit; sending it closes the link of the previous reminder
 * for the same enrolment, so only the latest reminder's link can be paid.
 */
export async function reminderLink(env: Env, repo: Repo, enrId: string, amount: number) {
  if (easebuzzEnvironment(env) === 'test') throw new Error('Sandbox checkout links are for internal testing');
  const link = await createPaymentLink(env, repo, enrId, amount, 'Email automation', { kind: 'reminder' });
  const old =
    (
      await env.DB.prepare(
        "SELECT id,provider,provider_ref,is_test FROM payment_links WHERE enrollment_id=? AND kind='reminder' AND status='created' AND rowid<(SELECT rowid FROM payment_links WHERE id=?)",
      )
        .bind(enrId, link.id)
        .all<any>()
    ).results || [];
  await env.DB.prepare(
    "UPDATE payment_links SET status='replaced' WHERE enrollment_id=? AND kind='reminder' AND status='created' AND rowid<(SELECT rowid FROM payment_links WHERE id=?)",
  )
    .bind(enrId, link.id)
    .run();
  const cfg = await repo.setting<any>('cfg');
  for (const l of old) {
    if (!String(l.provider).startsWith('razorpay')) continue;
    try {
      await razorpayCancel(
        {
          env,
          mode: l.provider.endsWith('-mock') ? 'mock' : modeFor(env, cfg, 'razorpay', !!l.is_test),
          isTest: !!l.is_test,
        },
        l.provider_ref,
      );
    } catch (e) {
      console.error('razorpay cancel', l.id, e);
    }
  }
  // the reminder e-mail is what sends this link
  const e = await repo.get<any>('enrollment', enrId);
  const parent = ((e ? (await repo.get<any>('student', e.stu))?.parents : null) || [])[0];
  await markLinkSent(env, link.id, {
    by: 'Payment reminder',
    via: 'Email',
    to: parent?.email,
    recipient: parent?.name,
  });
  return link;
}

/** Remembers who sent a link to the parent, how and when (Payments → Payment links). */
export async function markLinkSent(
  env: Env,
  linkId: string,
  s: {
    by: string;
    byId?: string;
    via: string;
    to?: string;
    recipient?: string;
    commId?: string;
    status?: string;
  },
) {
  const at = nowIso();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO payment_link_sends (link_id, sent_by, sent_by_id, sent_via, sent_to, recipient, sent_at, comm_id, status) VALUES (?,?,?,?,?,?,?,?,?)',
    ).bind(
      linkId,
      s.by,
      s.byId ?? null,
      s.via,
      s.to || null,
      s.recipient || null,
      at,
      s.commId ?? null,
      s.status ?? null,
    ),
    env.DB.prepare(
      'UPDATE payment_links SET sent_by=?, sent_by_id=?, sent_via=?, sent_to=?, sent_at=?, sends=COALESCE(sends,0)+1 WHERE id=?',
    ).bind(s.by, s.byId ?? null, s.via, s.to || null, at, linkId),
  ]);
}

// ---------------- Payment links shared from an opportunity ----------------
// The enrolment form is filled in when the link is shared. It is checked then (dry run) and kept with the link;
// when the parent pays, the same changes are applied – the student is enrolled – and the payment is recorded.
const DRAFT_COLLS = ['students', 'enr', 'opps', 'leads', 'ms', 'notifs', 'audit'];
/** The parent's payment is what enrols the student: whoever may share the link has enrolment rights for this one form. */
export function linkPerms(perms: any, user: User) {
  const p = structuredClone(perms || {});
  p.enrollments ||= {};
  const cur = String(p.enrollments[user.role] || '');
  if (!cur.includes('C')) p.enrollments[user.role] = cur + 'C';
  return p;
}
/** Counsellors (edit opportunities), enrolment staff and payment staff may share an opportunity's payment link. */
export const canShareOppLink = (perms: any, user: User) =>
  String(perms?.enrollments?.[user.role] || '').includes('C') ||
  String(perms?.opportunities?.[user.role] || '').includes('E') ||
  String(perms?.payments?.[user.role] || '').includes('C');

/** Opportunity payment links: live Easebuzz, or the Easebuzz test checkout on development/UAT copies (never production). */
export const oppLinksAllowed = (env: Env) => easebuzzEnvironment(env) === 'prod' || env.APP_ENV !== 'production';

/** Read the enrolment and student from a walk-in link before the student has paid. */
export function walkInLinkDraft(link: { kind?: string; draft?: string; enrollment_id: string }) {
  if (link.kind !== 'walk-in' || !link.draft) return null;
  const changes: Change[] = JSON.parse(link.draft);
  const enrollment = changes.find((c) => c.coll === 'enr' && c.id === link.enrollment_id)?.doc;
  if (!enrollment) return null;
  const student = changes.find((c) => c.coll === 'students' && c.id === enrollment.stu)?.doc;
  return { enrollment, student };
}

export async function createWalkInPaymentLink(
  env: Env,
  repo: Repo,
  user: User,
  perms: any,
  changes: Change[],
  amount?: number,
) {
  if (!can(perms, user, 'enrollments', 'C') || !can(perms, user, 'payments', 'C'))
    throw new HttpError(403, 'You need enrolment and payment access to create a walk-in payment link');
  if (repo.isTest || easebuzzEnvironment(env) !== 'prod')
    throw new Error('Walk-in payment links require live Easebuzz');
  if (
    !Array.isArray(changes) ||
    !changes.length ||
    changes.length > 20 ||
    changes.some(
      (c) => !c || c.op !== 'upsert' || !c.doc || !DRAFT_COLLS.includes(c.coll) || ['opps', 'leads'].includes(c.coll),
    )
  )
    throw new Error('Fill in the walk-in enrolment details first');
  const enrolments = changes.filter((c) => c.coll === 'enr');
  const order = enrolments[0];
  if (enrolments.length !== 1 || order.base || order.doc.opp || order.doc.test || order.doc.sandboxCheckout)
    throw new Error('The form must hold one new walk-in enrolment');
  if (!user.scope.includes(order.doc.branch)) throw new HttpError(403, 'Enrolment is outside your branch access');
  if (
    changes.some(
      (c) =>
        (c.coll === 'students' && c.id !== order.doc.stu) ||
        (c.coll === 'ms' && (c.base || c.doc.enr !== order.id || c.doc.op !== 'enrol')),
    )
  )
    throw new Error('The form can change only this student and enrolment');

  const draft = JSON.stringify(changes);
  const existingLink = async () => {
    const open = await env.DB.prepare("SELECT * FROM payment_links WHERE kind='walk-in' AND enrollment_id=?")
      .bind(order.id)
      .first<any>();
    if (!open) return null;
    if (
      open.draft !== draft ||
      open.draft_by !== user.id ||
      (amount != null && r2(amount) !== open.amount) ||
      open.status !== 'created' ||
      linkExpired(open)
    )
      throw new Error('A payment link already exists for this draft. Start a new registration to create another link.');
    return {
      id: open.id,
      provider: open.provider,
      sandbox: false,
      url: payLinkUrl(env, open.id),
      amount: open.amount,
      currency: open.currency,
      enrollmentId: order.id,
      expiresAt: open.expires_at,
      kind: 'walk-in',
    };
  };
  const existing = await existingLink();
  if (existing) return existing;
  if (await repo.get('enrollment', order.id)) throw new Error('This enrolment already exists');

  const check = await applySync(env, repo, user, perms, structuredClone(changes), [], { dryRun: true });
  if (!check.ok) throw new Error(check.rejected.map((x) => x.reason).join('; '));
  const e = check.docs.find((x) => x.coll === 'enr')?.doc;
  if (!e || e.test) throw new Error('The form must hold one new live enrolment');
  const s = check.docs.find((x) => x.coll === 'students')?.doc || (await repo.get<any>('student', e.stu));
  if (!s || s.test) throw new Error('Select a live student profile');
  const amt = r2(amount ?? e.sched?.[0]?.amt ?? e.total);
  if (amt !== e.sched?.[0]?.amt && amt !== e.total) throw new Error('Pay the first instalment or the full fee');
  const program = await repo.get<any>('program', e.prog);
  const parent = s.parents?.[0] || {};
  try {
    const link = await makeLink(env, repo, {
      amount: amt,
      currency: e.cur,
      enrollmentId: e.id,
      sandbox: false,
      createdBy: user.name,
      createdById: user.id,
      draft,
      draftBy: user.id,
      kind: 'walk-in',
      description: `Lab of Future – ${program?.name || e.prog} – ${s.first} ${s.last} (${e.id})`,
      customer: { name: parent.name, email: parent.email, phone: parent.mobile },
    });
    return { ...link, kind: 'walk-in' };
  } catch (error) {
    // Another request may have saved this draft, or the audit write may have failed after the link was saved.
    const saved = await existingLink();
    if (saved) return saved;
    throw error;
  }
}

export async function createOppPaymentLink(
  env: Env,
  repo: Repo,
  user: User,
  perms: any,
  oppId: string,
  changes: Change[],
  amount: number | undefined,
) {
  if (!oppLinksAllowed(env)) throw new Error('Opportunity payment links require live Easebuzz in production.');
  const opp = await repo.get<any>('opp', oppId);
  if (!opp || repo.isTest || opp.test) throw new Error('Opportunity not found');
  if (['Enrolled', 'Lost'].includes(opp.stage))
    throw new Error(`This opportunity is already ${opp.stage.toLowerCase()}`);
  if (!Array.isArray(changes) || !changes.length || changes.length > 20)
    throw new Error('Fill in the enrolment details first');
  if (changes.some((c) => !c || c.op !== 'upsert' || !DRAFT_COLLS.includes(c.coll)))
    throw new Error('The payment link form can hold only the student, the enrolment and the opportunity');
  const enrCh = changes.filter((c) => c.coll === 'enr');
  if (enrCh.length !== 1 || enrCh[0].doc?.opp !== oppId || enrCh[0].base)
    throw new Error('The form must hold one new enrolment for this opportunity');
  if (
    changes.some((c) => (c.coll === 'opps' && c.id !== oppId) || (c.coll === 'leads' && (c.id !== opp.lead || !c.base)))
  )
    throw new Error('The form can change only this opportunity and its lead');
  const draft: Change[] = changes.map((c) => ({
    coll: c.coll,
    id: c.id,
    op: 'upsert' as const,
    doc: c.doc,
    ...(c.base ? { base: c.base } : {}),
  }));
  const check = await applySync(env, repo, user, linkPerms(perms, user), structuredClone(draft), [], { dryRun: true });
  if (!check.ok) throw new Error(check.rejected.map((x) => x.reason).join('; '));
  const e = check.docs.find((x) => x.coll === 'enr')!.doc;
  const stu = check.docs.find((x) => x.coll === 'students')?.doc || (await repo.get<any>('student', e.stu));
  const lead = await repo.get<any>('lead', opp.lead);
  const amt = r2(amount ?? e.sched?.[0]?.amt ?? e.total);
  if (!(amt > 0) || amt > e.total + 0.005)
    throw new Error(`Amount must be between 0 and the fee ${money(e.total, e.cur)}`);
  const parent = (stu?.parents || [])[0] || {};
  const programs = await repo.many<any>('program');
  // One open link per opportunity: a new one replaces the previous (a payment on an older link still enrols only once)
  const link = await makeLink(env, repo, {
    amount: amt,
    currency: e.cur,
    enrollmentId: e.id,
    sandbox: easebuzzEnvironment(env) === 'test',
    createdBy: user.name,
    createdById: user.id,
    oppId,
    draft: JSON.stringify(draft),
    draftBy: user.id,
    kind: 'opp',
    description: `Lab of Future – ${(programs.find((p) => p.id === e.prog) || { name: e.prog }).name} – ${stu ? `${stu.first} ${stu.last}` : opp.student} (${oppId})`,
    customer: {
      name: parent.name || lead?.parent || opp.parent || opp.student,
      email: parent.email || lead?.email,
      phone: parent.mobile || lead?.phone,
    },
  });
  await env.DB.prepare(
    "UPDATE payment_links SET status='replaced' WHERE opp_id=? AND status='created' AND draft IS NOT NULL AND rowid<(SELECT rowid FROM payment_links WHERE id=?)",
  )
    .bind(oppId, link.id)
    .run();
  const full = amt >= e.total - 0.005;
  opp.hist = [
    ...(opp.hist || []),
    {
      at: nowIso(),
      by: user.name,
      text: `Payment link ${link.id} shared: ${money(amt, e.cur)}${full ? ' (full fee)' : ` of ${money(e.total, e.cur)} (first instalment)`} – the student is enrolled automatically on payment`,
    },
  ];
  await repo.put('opp', opp);
  return {
    ...link,
    opp: oppId,
    enrollment: e.id,
    total: e.total,
    full,
    student: stu ? `${stu.first} ${stu.last}` : opp.student,
    oppDoc: opp,
  };
}

/** Apply the stored enrolment form after the gateway confirms payment. */
async function enrolFromDraft(
  env: Env,
  repo: Repo,
  link: any,
): Promise<{ enrId: string; jobs: Job[] } | { error: string }> {
  const have = await repo.get<any>('enrollment', link.enrollment_id);
  if (have) return { enrId: have.id, jobs: [] };
  const opp = link.opp_id ? await repo.get<any>('opp', link.opp_id) : null;
  const walkIn = walkInLinkDraft(link);
  if (!opp && !walkIn) return { error: 'the opportunity no longer exists' };
  if (opp?.stage === 'Enrolled') {
    // Enrolled meanwhile (at the counter or through another link): the payment goes to that enrolment
    const e = (await repo.many<any>('enrollment', "json_extract(data,'$.opp')=?", [opp.id])).find(
      (x) => x.status !== 'Withdrawn',
    );
    return e ? { enrId: e.id, jobs: [] } : { error: 'the opportunity is enrolled but its enrolment was not found' };
  }
  if (opp?.stage === 'Lost') return { error: 'the opportunity was marked lost' };
  const user = link.draft_by ? await loadUser(repo, link.draft_by) : null;
  if (!user) return { error: 'the staff member who shared the link no longer has access' };
  if (!user.scope.includes(opp?.branch || walkIn?.enrollment.branch))
    return { error: `${user.name} no longer has access to this branch` };
  const draft: Change[] = JSON.parse(link.draft);
  for (const c of draft) if (c.coll === 'enr' && c.doc) c.doc.date = dayKey(new Date()); // enrolled on the day the parent paid
  const perms = await repo.setting<any>('perms');
  const r = await applySync(env, repo, user, opp ? linkPerms(perms, user) : perms, draft);
  if (!r.ok) return { error: r.rejected.map((x) => x.reason).join('; ') };
  await addAudit(
    repo,
    'Enrolled from payment link',
    link.enrollment_id,
    `${opp?.id || link.enrollment_id} enrolled when the parent paid ${link.id}`,
    'Payment gateway',
  );
  return { enrId: link.enrollment_id, jobs: r.jobs };
}

/** A Telr order closes on Telr's side after a while; a link that is still valid in the CRM gets a fresh order. */
export async function reopenTelrOrder(env: Env, repo: Repo, link: any) {
  let name = 'Parent',
    email: string | undefined,
    phone: string | undefined;
  const e = await repo.get<any>('enrollment', link.enrollment_id);
  if (e) {
    const p = ((await repo.get<any>('student', e.stu))?.parents || [])[0] || {};
    name = p.name || name;
    email = p.email;
    phone = p.mobile;
  } else if (link.opp_id) {
    const o = await repo.get<any>('opp', link.opp_id);
    const l = o ? await repo.get<any>('lead', o.lead) : null;
    name = l?.parent || o?.parent || name;
    email = l?.email;
    phone = l?.phone;
  }
  const cfg = await repo.setting<any>('cfg');
  const base = env.APP_BASE_URL.replace(/\/+$/, '');
  const r = await telrCreate(
    { env, mode: modeFor(env, cfg, 'telr', !!link.is_test), isTest: !!link.is_test },
    {
      linkId: link.id,
      amount: link.amount,
      currency: link.currency,
      description: `Lab of Future – payment ${link.id}`,
      customer: { name, email, phone },
      returnUrl: `${base}/webhooks/pay/return?link=${link.id}`,
      callbackUrl: `${base}/webhooks/telr`,
    },
  );
  await env.DB.prepare("UPDATE payment_links SET provider_ref=?, url=? WHERE id=? AND status='created'")
    .bind(r.providerRef, r.url, link.id)
    .run();
  return r.url;
}

/** Marks a link paid and records the CRM payment exactly once (webhook, return URL or reconciliation). */
export async function settleLink(
  env: Env,
  repo: Repo,
  linkId: string,
  info: { amount: number; txnRef: string; method: string },
) {
  const link = await env.DB.prepare('SELECT * FROM payment_links WHERE id=?').bind(linkId).first<any>();
  if (!link) throw new Error('Payment link not found');
  if (link.status === 'paid') return { already: true, paymentId: link.payment_id };
  // Claim the link atomically so concurrent webhook + return URL cannot double-record
  const claim = await env.DB.prepare("UPDATE payment_links SET status='paid', paid_at=? WHERE id=? AND status<>'paid'")
    .bind(nowIso(), linkId)
    .run();
  if (!claim.meta.changes) return { already: true };
  repo.isTest = repo.isTest || !!link.is_test;
  let p: any;
  let jobs: Job[] = [];
  try {
    let enrId = link.enrollment_id;
    let amt = Math.min(info.amount || link.amount, link.amount);
    if (link.draft) {
      // Enrol the student first, then record the payment against that enrolment.
      const ready = await enrolFromDraft(env, repo, link);
      const e = 'enrId' in ready ? await repo.get<any>('enrollment', ready.enrId) : null;
      const open = e ? r2(e.total - e.paid) : 0;
      if (!('enrId' in ready) || !e || open <= 0.005)
        return await paidNotApplied(
          env,
          repo,
          link,
          info,
          'error' in ready ? ready.error : 'the enrolment is already fully paid',
        );
      enrId = e.id;
      jobs = ready.jobs;
      amt = Math.min(amt, open);
    }
    p = await recordPayment(repo, {
      enr: enrId,
      amt,
      method: info.method,
      ref: info.txnRef,
      by: 'Payment gateway',
      gateway: { provider: link.provider, link: linkId, ref: link.provider_ref, txn: info.txnRef },
    });
  } catch (err) {
    // nothing was recorded – reopen the link so the gateway can retry
    await env.DB.prepare('UPDATE payment_links SET status=?, paid_at=NULL WHERE id=? AND payment_id IS NULL')
      .bind(link.status, linkId)
      .run();
    throw err;
  }
  // The payment exists from here on: the link stays paid whatever happens next
  await env.DB.prepare('UPDATE payment_links SET payment_id=? WHERE id=?').bind(p.id, linkId).run();
  try {
    await sendPaidLms(env, repo, p.enr);
    const s = await repo.get<any>('student', p.stu);
    await notify(repo, {
      type: 'pay',
      sev: 'ok',
      text: `Payment received online: ${money(p.amt, p.cur)} – ${s?.first} ${s?.last} (${p.rc})`,
      route: { page: 'payRecords' },
      roles: ['Reception', 'Centre Administrator', 'Management'],
      branch: p.branch,
    });
    await addAudit(
      repo,
      'Payment recorded (gateway)',
      p.id,
      `${money(p.amt, p.cur)} · ${link.provider} ${info.txnRef} · ${p.rc}`,
      'Payment gateway',
    );
  } catch (e) {
    console.error('post-payment notification failed', e);
  }
  return { paymentId: p.id, payment: p, jobs };
}

/** The parent paid but the student could not be enrolled automatically: the link stays paid and the centre finishes by hand. */
async function paidNotApplied(env: Env, repo: Repo, link: any, info: { amount: number; txnRef: string }, why: string) {
  await env.DB.prepare('UPDATE payment_links SET apply_error=? WHERE id=?').bind(why.slice(0, 500), link.id).run();
  const opp = link.opp_id ? await repo.get<any>('opp', link.opp_id) : null;
  const walkIn = walkInLinkDraft(link);
  const text = `Online payment ${money(info.amount || link.amount, link.currency)} received on link ${link.id}${opp ? ` for ${opp.student}` : ''}, but the student could not be enrolled automatically: ${why}. Enrol the student and record the payment with reference ${info.txnRef}.`;
  try {
    await notify(repo, {
      type: 'pay',
      sev: 'crit',
      text: text.slice(0, 300),
      route: { page: walkIn ? 'payLinks' : 'opps' },
      roles: ['Reception', 'Centre Administrator', 'Admissions Head'],
      branch: opp?.branch || walkIn?.enrollment.branch,
    });
    await addAudit(
      repo,
      'Payment link paid – enrolment not completed',
      link.id,
      text.slice(0, 1000),
      'Payment gateway',
    );
  } catch (e) {
    console.error('paid-not-applied notification failed', e);
  }
  return { paymentId: null as string | null, needsManual: true, reason: why, jobs: [] as Job[] };
}

const SECRET_KEYS = /token|secret|salt|password|authkey|signature|hash|^key$|api[_-]?key/i;
const scrub = (v: unknown): string => {
  if (typeof v === 'string') {
    try {
      return scrub(JSON.parse(v));
    } catch {
      return v.replace(/([?&](?:token|access_token|wstoken)=)[^&\s"]+/gi, '$1***');
    }
  }
  return JSON.stringify(v, (k, val) => (k && SECRET_KEYS.test(k) ? '***' : val));
};
export async function logInbound(
  env: Env,
  integration: string,
  operation: string,
  ok: boolean,
  request: unknown,
  response: unknown,
  ref?: string,
  isTest = false,
  error?: string,
  status = ok ? 200 : 400,
) {
  await writeLog(env, {
    integration,
    direction: 'in',
    operation,
    mode: 'live',
    ok,
    status,
    request: scrub(request),
    response: scrub(response),
    ref,
    isTest,
    error,
  });
}

export { fmtDT };
