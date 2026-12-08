// Public webhook endpoints. Each one authenticates the sender (signature or shared token), is idempotent,
// and logs the request in integration_logs (Testing Console → Logs).
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Env, Job } from '../types';
import { HttpError } from '../types';
import { Repo, nowIso } from '../lib/db';
import { normPhone } from '../lib/indexing';
import { hmacSha256Hex, safeEqual, sha256Hex } from '../lib/crypto';
import { createLead, addEv, addAudit, notify, type NewLeadInput } from '../domain/core';
import { allow, clientIp } from '../lib/ratelimit';
import { logInbound, settleLink, linkExpired, reopenTelrOrder } from '../domain/workflows';
import { money } from '../domain/core';
import { dispatch } from '../jobs';
import { modeFor } from '../integrations/base';
import { verifyHubSignature, parseWebhook } from '../integrations/whatsapp';
import { parseGupshupDelivery, parseGupshupSubmission } from '../integrations/gupshup';
import { parseLeadgenWebhook, fetchLead, mapLead } from '../integrations/meta';
import { parseStatus } from '../integrations/exotel';
import { razorpayVerifyWebhook, telrCheck } from '../integrations/payments';
import { easebuzzVerifyResponse } from '../integrations/easebuzz';
import { confirmEasebuzz } from '../domain/easebuzz-payments';
import { parseWebsiteSubmission, websiteLeadRoute, WEBSITE_SUBMISSIONS, WEBSITE_SUBMISSION_MAX_BYTES } from '../integrations/website-submissions';

type WEnv = { Bindings: Env; Variables: { isTest: boolean } };
export const webhooks = new Hono<WEnv>();

/** Internal marker the Testing Console puts on simulated events (never sent by providers). */
export const testToken = async (env: Env) => 'lof-test.' + (await hmacSha256Hex(env.JWT_SECRET, 'testing-console')).slice(0, 32);
webhooks.use('*', async (c, next) => {
  const h = c.req.header('x-lof-test');
  c.set('isTest', !!h && safeEqual(h, await testToken(c.env)));
  await next();
});

const waitOf = (c: any) => (p: Promise<unknown>) => c.executionCtx.waitUntil(p);
const isTestReq = (c: any): boolean => c.get('isTest');

/** Allowed browser origins for the embedded enquiry form (array or comma-separated text from Configuration). */
const originsOf = (cfg: any): string[] => {
  const o = cfg?.integ?.web?.origins;
  return (Array.isArray(o) ? o : String(o || '').split(',')).map((x: string) => x.trim().replace(/\/+$/, '')).filter(Boolean);
};

/** Returns false if this provider event was already processed. */
async function firstTime(env: Env, provider: string, eventId: string) {
  const r = await env.DB.prepare('INSERT OR IGNORE INTO webhook_events (provider,event_id) VALUES (?,?)').bind(provider, eventId).run();
  return r.meta.changes > 0;
}

// ------------------------------------------------------------------ Website enquiry form
// Server-to-server: header X-LOF-Signature = hex HMAC-SHA256(raw body, WEBSITE_FORM_SECRET)
// Browser embed:    origin must be listed in Configuration → Integrations → Website (cfg.integ.web.origins)
webhooks.post('/website', async (c) => {
  const raw = await c.req.text();
  const repo = new Repo(c.env.DB, 'Website form', isTestReq(c));
  const cfg = await repo.setting<any>('cfg');
  if (!cfg.integ?.web?.on && !isTestReq(c)) throw new HttpError(503, 'Website lead capture is disabled');
  const sig = c.req.header('x-lof-signature');
  const origin = c.req.header('origin') || '';
  const origins = originsOf(cfg);
  const signed = sig && c.env.WEBSITE_FORM_SECRET && safeEqual(await hmacSha256Hex(c.env.WEBSITE_FORM_SECRET, raw), sig);
  const browserPost = !signed && !!origin && origins.includes(origin);
  if (browserPost && !isTestReq(c)) {
    if (!(await allow(c.env, 'web-ip:' + clientIp(c.req.raw), 10, 600))) throw new HttpError(429, 'Too many enquiries from this connection – please call the centre');
  }
  if (!signed && !browserPost) {
    await logInbound(c.env, 'website', 'lead.submit', false, raw, { error: 'unauthorised' }, undefined, isTestReq(c), 'Bad signature / origin');
    throw new HttpError(401, 'Invalid signature');
  }
  let body: any;
  try { body = raw.trim().startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw)); } catch { throw new HttpError(400, 'Invalid body'); }
  if (body.website) return c.json({ ok: true }); // honeypot field filled by bots
  if (browserPost && c.env.TURNSTILE_SECRET && !isTestReq(c)) {
    const v = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: new URLSearchParams({ secret: c.env.TURNSTILE_SECRET, response: String(body['cf-turnstile-response'] || ''), remoteip: clientIp(c.req.raw) }) }).then((r) => r.json<any>()).catch(() => ({ success: false }));
    if (!v.success) throw new HttpError(400, 'Please complete the security check and try again');
  }
  for (const k of Object.keys(body)) if (typeof body[k] === 'string') body[k] = body[k].slice(0, 2000);
  for (const k of ['student', 'parent', 'phone', 'branch', 'prog']) if (!String(body[k] || '').trim()) throw new HttpError(400, `${k} is required`);
  try {
    const r = await createLead(repo, {
      student: body.student, parent: body.parent, phone: body.phone, email: body.email, branch: body.branch, prog: body.prog, src: 'Website',
      camp: body.campaign || 'Website Organic', cat: ['Hot', 'Warm', 'Cold'].includes(body.category) ? body.category : 'Warm', dob: body.dob, school: body.school, grade: body.grade,
      wa: body.wa_consent === true || body.wa_consent === 'on' || body.wa_consent === '1', em: body.email_consent === true || body.email_consent === 'on' || body.email_consent === '1',
      notes: body.message || '', external: { utm: body.utm || undefined, page: body.page || undefined },
    }, 'Website form');
    await dispatch(c.env, waitOf(c), r.queuedComms.map((id) => ({ kind: 'send_comm' as const, id })));
    await logInbound(c.env, 'website', 'lead.submit', true, raw, { lead: r.lead.id }, r.lead.id, isTestReq(c));
    const res = c.json({ ok: true, reference: r.lead.id });
    if (origin && origins.includes(origin)) res.headers.set('access-control-allow-origin', origin);
    return res;
  } catch (e: any) {
    await logInbound(c.env, 'website', 'lead.submit', false, raw, { error: e.message }, undefined, isTestReq(c), e.message);
    throw new HttpError(422, e.message);
  }
});
webhooks.options('/website', async (c) => {
  const cfg = await new Repo(c.env.DB).setting<any>('cfg');
  const origin = c.req.header('origin') || '';
  if (!originsOf(cfg).includes(origin)) return c.body(null, 403);
  return c.body(null, 204, { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type' });
});

// ------------------------------------------------------------------ Website dashboard submissions
const websiteLeads = new Hono<WEnv>();
websiteLeads.onError((error, c) => {
  if (error instanceof HttpError) {
    return c.json({ ok: false, error: error.message, message: error.message, details: error.details }, error.status as ContentfulStatusCode);
  }
  const ref = crypto.randomUUID();
  console.error('Website lead webhook failed', ref, error);
  return c.json({
    ok: false, error: 'Internal error', ref,
    message: 'The CRM could not process the submission. Please try sending it again.',
  }, 500);
});

websiteLeads.post('/', async (c) => {
  const secret = c.env.WEBSITE_LEAD_WEBHOOK_SECRET?.trim();
  if (!secret) throw new HttpError(503, 'The website connection is missing its access token. Please contact your CRM administrator.');
  const token = c.req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) throw new HttpError(401, 'The website access token is missing. Please check the website’s connection to the CRM.', { field: 'Authorization' });
  if (!safeEqual(token, secret)) throw new HttpError(401, 'The website access token is invalid. Please check the website’s connection to the CRM.', { field: 'Authorization' });
  if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new HttpError(415, 'Please send the form details in JSON format.', { field: 'Content-Type' });
  if (Number(c.req.header('content-length')) > WEBSITE_SUBMISSION_MAX_BYTES)
    throw new HttpError(413, 'Website submission exceeds 32 KiB');
  const raw = await c.req.arrayBuffer();
  if (raw.byteLength > WEBSITE_SUBMISSION_MAX_BYTES) throw new HttpError(413, 'Website submission exceeds 32 KiB');
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    throw new HttpError(400, 'The form details could not be read. Please send valid JSON.');
  }
  const submission = parseWebsiteSubmission(body);
  const repo = new Repo(c.env.DB, 'Website dashboard', isTestReq(c));
  const provider = WEBSITE_SUBMISSIONS[repo.isTest ? 1 : 0];
  const id = await sha256Hex(submission.submissionId);
  const event = c.env.DB.prepare('SELECT result FROM webhook_events WHERE provider=? AND event_id=?').bind(provider, id);
  const duplicate = (reference: string) => c.json({
    ok: true, reference, duplicate: true, message: 'Duplicate submission. The existing CRM lead was returned.',
  });
  const previous = await event.first<string>('result');
  if (previous) return duplicate(previous);
  const cfg = await repo.setting<any>('cfg');
  if (!cfg.integ?.web?.on) throw new HttpError(503, 'Website lead capture is disabled');

  let reference: string;
  try {
    const source = submission.source.toLowerCase();
    const src = source ? cfg.sources?.find(({ n }: { n: string }) => n.toLowerCase() === source)?.n : 'Website';
    if (!src) throw new HttpError(422, 'Please select a lead source that is set up in the CRM.', { field: 'source' });
    const route = await websiteLeadRoute(repo, submission);
    const camp = submission.input.camp || (src === 'Website' ? 'Website Organic' : undefined);
    const { lead } = await createLead(repo, { ...submission.input, ...route, src, camp }, repo.actor, {
      allowUnrouted: true, noAutoMessages: true, webhookEvent: { provider, id },
    });
    reference = lead.id;
  } catch (error) {
    const committed = await event.first<string>('result');
    if (committed) return duplicate(committed);
    throw error;
  }
  await logInbound(c.env, 'website', 'dashboard.lead.submit', true, { form: submission.input.external.website.form }, { lead: reference }, reference, repo.isTest, undefined, 201);
  return c.json({ ok: true, reference, message: 'Website lead created successfully.' }, 201);
});
websiteLeads.all('/', (c) => {
  c.header('Allow', 'POST');
  throw new HttpError(405, 'Use POST to submit a website lead');
});
webhooks.route('/website/leads', websiteLeads);

// ------------------------------------------------------------------ Meta Lead Ads
webhooks.get('/meta', (c) => {
  if (c.req.query('hub.mode') === 'subscribe' && c.env.META_VERIFY_TOKEN && safeEqual(c.req.query('hub.verify_token') || '', c.env.META_VERIFY_TOKEN)) return c.text(c.req.query('hub.challenge') || '');
  return c.text('Forbidden', 403);
});
webhooks.post('/meta', async (c) => {
  const raw = await c.req.text();
  if (!(await verifyHubSignature(raw, c.req.header('x-hub-signature-256'), c.env.META_APP_SECRET))) {
    await logInbound(c.env, 'meta', 'leadgen.webhook', false, raw, {}, undefined, isTestReq(c), 'Bad signature');
    throw new HttpError(401, 'Invalid signature');
  }
  const repo = new Repo(c.env.DB, 'Meta Lead Ads', isTestReq(c));
  const cfg = await repo.setting<any>('cfg');
  const changes = parseLeadgenWebhook(JSON.parse(raw));
  const [branches, programs] = await Promise.all([repo.many<any>('branch'), repo.many<any>('program')]);
  const created: string[] = [];
  const failed: { id: string; error: string }[] = [];
  const jobs: Job[] = [];
  for (const ch of changes) {
    const event = c.env.DB.prepare("SELECT result FROM webhook_events WHERE provider='meta' AND event_id=?").bind(ch.leadgenId);
    const previous = await event.first<{ result: string | null }>();
    if (previous?.result && !previous.result.startsWith('error: ')) continue;

    if (previous) {
      // Older versions reserved the event before importing and saved the result separately.
      const saved = await c.env.DB.prepare("SELECT id FROM docs WHERE type='lead' AND is_test=? AND json_extract(data,'$.external.metaLeadId')=? LIMIT 1")
        .bind(+repo.isTest, ch.leadgenId).first<string>('id');
      if (saved) {
        await c.env.DB.prepare("UPDATE webhook_events SET result=? WHERE provider='meta' AND event_id=?").bind(saved, ch.leadgenId).run();
        continue;
      }
      await c.env.DB.prepare("DELETE FROM webhook_events WHERE provider='meta' AND event_id=? AND (result IS NULL OR result LIKE 'error: %')")
        .bind(ch.leadgenId).run();
    }

    try {
      if (!cfg.integ?.meta?.on && !repo.isTest) throw new Error('Meta lead integration is disabled in Configuration');
      // The Testing Console uses synthetic lead IDs and mock Graph responses.
      const lead = await fetchLead({ env: c.env, cfg, mode: repo.isTest ? 'mock' : modeFor(c.env, cfg, 'meta'), isTest: repo.isTest }, ch.leadgenId, ch.formId);
      const input = mapLead(cfg, lead, branches, programs, ch);
      const r = await createLead(repo, input, 'Meta Lead Ads', { webhookEvent: { provider: 'meta', id: ch.leadgenId } });
      created.push(r.lead.id);
      jobs.push(...r.queuedComms.map((id) => ({ kind: 'send_comm' as const, id })));
    } catch (e) {
      // A concurrent delivery may already have committed the event and its lead.
      if (await event.first<string>('result')) continue;
      failed.push({ id: ch.leadgenId, error: e instanceof Error ? e.message : String(e) });
    }
  }
  const ok = failed.length === 0;
  const status = ok ? 200 : 503;
  await logInbound(c.env, 'meta', 'leadgen.webhook', ok, raw, { leads: created, failed }, created.join(','), repo.isTest, failed[0]?.error, status);
  await dispatch(c.env, waitOf(c), jobs);
  if (!ok) {
    c.executionCtx.waitUntil(Promise.all(failed.map(({ id, error }) =>
      notify(repo, { type: 'none', sev: 'crit', text: `Meta lead ${id} could not be imported: ${error}`, route: { page: 'testing' }, roles: ['System Administrator', 'Admissions Head'] }),
    )));
  }
  // Meta retries failed requests. Completed entries in a partially failed batch are safe to redeliver.
  return c.json({ ok, received: changes.length, leads: created, ...(ok ? {} : { error: 'Meta lead import incomplete' }) }, status);
});

// ------------------------------------------------------------------ Gupshup WhatsApp Flow submissions
webhooks.post('/gupshup/leads', async (c) => {
  const secret = c.env.GUPSHUP_WEBHOOK_SECRET;
  if (!secret) throw new HttpError(503, 'Gupshup lead capture is not configured');
  const token = c.req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
  if (!token || !safeEqual(token, secret)) throw new HttpError(401, 'Invalid Gupshup webhook token');

  const raw = await c.req.text();
  if (raw.length > 16_384) throw new HttpError(413, 'Gupshup submission is too large');
  const { id, input } = parseGupshupSubmission(JSON.parse(raw));
  const repo = new Repo(c.env.DB, 'Gupshup', isTestReq(c));
  const provider = repo.isTest ? 'gupshup-test' : 'gupshup';
  const event = c.env.DB.prepare('SELECT result FROM webhook_events WHERE provider=? AND event_id=?').bind(provider, id);
  const duplicate = (reference: string) => c.json({ ok: true, reference, duplicate: true });
  const existing = await event.first<string>('result');
  if (existing) return duplicate(existing);

  let reference: string;
  try {
    const { lead } = await createLead(repo, input, repo.actor, { noAutoMessages: true, webhookEvent: { provider, id } });
    reference = lead.id;
  } catch (error) {
    // A simultaneous retry can commit the same submission while this request is being prepared.
    const committed = await event.first<string>('result');
    if (committed) return duplicate(committed);
    throw error;
  }
  await logInbound(c.env, 'gupshup', 'lead.submit', true, {}, { lead: reference }, reference, repo.isTest);
  return c.json({ ok: true, reference });
});

// ------------------------------------------------------------------ Gupshup Enterprise delivery reports
webhooks.post('/gupshup/delivery/:pathToken?', async (c) => {
  const secret = c.env.GUPSHUP_DELIVERY_WEBHOOK_SECRET;
  if (!secret) throw new HttpError(503, 'Gupshup delivery callback is not configured');
  const token = c.req.header('x-lof-gupshup-delivery-token') ?? c.req.param('pathToken') ?? c.req.query('token');
  if (!token || !safeEqual(token, secret)) throw new HttpError(401, 'Invalid Gupshup delivery token');

  const raw = await c.req.text();
  if (raw.length > 65_536) throw new HttpError(413, 'Gupshup delivery body is too large');
  const events = parseGupshupDelivery(raw, c.req.header('content-type') || '', c.env);
  if (!events.length) return c.json({ ok: true, recorded: 0 });

  const isTest = isTestReq(c) || !!c.env.GUPSHUP_DELIVERY_TEST_PHONE;
  const provider = isTest ? 'gupshup-delivery-test' : 'gupshup-delivery';
  const data = JSON.stringify(events);
  // Save each event and its deduplication key together, including when callbacks are retried concurrently.
  const [logged] = await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO integration_logs
      (integration,direction,operation,mode,method,status,ok,response,error,ref,is_test)
      SELECT 'gupshup','in','messages.delivery','live','POST',200,
        json_extract(value,'$.status') <> 'FAILED', json_remove(value,'$.eventId'),
        CASE WHEN json_extract(value,'$.status')='FAILED' THEN
          COALESCE(NULLIF(json_extract(value,'$.cause'),''),'Delivery failed') ||
          CASE WHEN json_extract(value,'$.code') <> '' THEN ' (' || json_extract(value,'$.code') || ')' ELSE '' END
        END, json_extract(value,'$.messageId'), ?
      FROM json_each(?) AS event WHERE NOT EXISTS (
        SELECT 1 FROM webhook_events WHERE provider=? AND event_id=json_extract(event.value,'$.eventId')
      )`).bind(isTest ? 1 : 0, data, provider),
    c.env.DB.prepare(`INSERT OR IGNORE INTO webhook_events (provider,event_id)
      SELECT ?, json_extract(value,'$.eventId') FROM json_each(?)`).bind(provider, data),
  ]);
  return c.json({ ok: true, recorded: logged.meta.changes });
});

// ------------------------------------------------------------------ LMS lead submissions
const LMS_LEAD_MAX_BYTES = 16_384;
const LMS_UTM_FIELDS = {
  source: 'UTM Source',
  medium: 'UTM Medium',
  campaign: 'UTM Campaign',
  term: 'UTM Term',
  content: 'UTM Content',
};

function lmsEnquiryTime(timestamp: string) {
  const parts = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})?$/.exec(timestamp);
  if (!parts) throw new HttpError(400, 'Timestamp must include a date and time, for example 2026-10-30T16:55:59+05:30');
  const [, day, time, fraction = '', offset = '+05:30'] = parts;
  const local = `${day}T${time}${fraction}`;
  const wallClock = new Date(local + 'Z');
  if (!Number.isFinite(wallClock.getTime()) || wallClock.toISOString().slice(0, 19) !== `${day}T${time}`)
    throw new HttpError(400, 'Timestamp is not a valid date and time');

  const submitted = new Date(local + offset);
  if (!Number.isFinite(submitted.getTime())) throw new HttpError(400, 'Invalid LMS timestamp offset');
  return submitted.toISOString();
}

async function parseLmsLead(body: unknown): Promise<{
  id: string;
  input: Omit<NewLeadInput, 'src'>;
  utmSource?: string;
}> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Expected a JSON object');
  const fieldKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const fields = Object.entries(body).map(([key, value]) => [fieldKey(key), value] as const);
  const field = (name: string, max: number, allowNumber = false) => {
    const key = fieldKey(name);
    const matches = fields.filter(([fieldName]) => fieldName === key);
    if (matches.length > 1) throw new HttpError(400, `Send only one ${name} field`);
    const raw = matches[0]?.[1];
    if (raw == null) return '';
    if (typeof raw !== 'string' && !(allowNumber && Number.isSafeInteger(raw)))
      throw new HttpError(400, `${name} must be ${allowNumber ? 'text or an integer' : 'text'}`);
    const value = String(raw).trim();
    if (value.length > max) throw new HttpError(400, `${name} must be at most ${max} characters`);
    return value;
  };

  const parent = field('Parent Name', 120);
  const phone = field('Phone', 25, true);
  const email = field('Email', 160);
  const timestamp = field('Timestamp', 35);
  if (!parent || !phone || !timestamp) throw new HttpError(400, 'Timestamp, Parent Name and Phone are required');
  if (!/^\+?\d{7,15}$/.test(phone.replace(/[\s()-]/g, ''))) throw new HttpError(400, 'Phone must contain 7 to 15 digits');
  if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw new HttpError(400, 'Enter a valid e-mail address');
  const enq = lmsEnquiryTime(timestamp);
  const childAge = field('Child Age', 40, true);
  const interest = field('Interest', 500);
  const submissionId = field('Submission ID', 512, true);
  const notes: string[] = [];
  if (childAge) notes.push(`Child age: ${childAge}`);
  if (interest) notes.push(`Interest: ${interest}`);
  const utm: Record<string, string> = {};
  for (const [key, label] of Object.entries(LMS_UTM_FIELDS)) {
    const value = field(label, 200);
    if (!value) continue;
    utm[key] = value;
    notes.push(`${label}: ${value}`);
  }
  const id = submissionId
    ? `id:${submissionId}`
    : `payload:${await sha256Hex(JSON.stringify([enq, parent, phone, email, childAge, interest, utm]))}`;
  return {
    id,
    utmSource: utm.source,
    input: {
      student: parent, parent, phone, email, enq,
      branch: field('Branch', 60) || 'BLR',
      prog: field('Programme', 60) || 'ROB',
      age: /^\d{1,2}$/.test(childAge) ? Number(childAge) : undefined,
      camp: utm.campaign, notes: notes.join(' · '),
      external: {
        lms: submissionId ? { submissionId } : undefined,
        childAge: childAge || undefined,
        interest: interest || undefined,
        utm: Object.keys(utm).length ? utm : undefined,
      },
    },
  };
}

webhooks.post('/lms/leads', async (c) => {
  const secret = c.env.LMS_LEAD_WEBHOOK_SECRET?.trim();
  if (!secret) throw new HttpError(503, 'LMS lead webhook is not configured');
  const token = c.req.header('authorization')?.match(/^Bearer (.+)$/i)?.[1];
  if (!token || !safeEqual(token, secret)) throw new HttpError(401, 'Invalid LMS lead webhook token');

  const raw = await c.req.arrayBuffer();
  if (raw.byteLength > LMS_LEAD_MAX_BYTES) throw new HttpError(413, 'LMS lead submission is too large');
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    throw new HttpError(400, 'Invalid UTF-8 JSON body');
  }
  const { id, input, utmSource } = await parseLmsLead(body);
  const repo = new Repo(c.env.DB, 'LMS', isTestReq(c));
  const provider = repo.isTest ? 'lms-leads-test' : 'lms-leads';
  const event = c.env.DB.prepare('SELECT result FROM webhook_events WHERE provider=? AND event_id=?').bind(provider, id);
  const duplicate = (reference: string) => c.json({ ok: true, reference, duplicate: true });
  const existing = await event.first<string>('result');
  if (existing) return duplicate(existing);

  let reference: string;
  try {
    const cfg = await repo.setting<{ sources?: { n: string }[] }>('cfg');
    const source = utmSource?.toLowerCase();
    const src = cfg.sources?.find(({ n }) => n.toLowerCase() === source)?.n || 'Website';
    const { lead } = await createLead(repo, { ...input, src }, repo.actor, {
      noAutoMessages: true, webhookEvent: { provider, id },
    });
    reference = lead.id;
  } catch (error) {
    // The event and lead commit together, including when two deliveries race.
    const committed = await event.first<string>('result');
    if (committed) return duplicate(committed);
    throw error;
  }
  await logInbound(c.env, 'lms-leads', 'lead.submit', true, {}, { lead: reference }, reference, repo.isTest);
  return c.json({ ok: true, reference });
});
webhooks.all('/lms/leads', (c) => c.json({ error: 'Use POST to submit an LMS lead' }, 405, { Allow: 'POST' }));

// ------------------------------------------------------------------ WhatsApp Cloud API
webhooks.get('/whatsapp', (c) => {
  if (c.req.query('hub.mode') === 'subscribe' && c.env.WHATSAPP_VERIFY_TOKEN && safeEqual(c.req.query('hub.verify_token') || '', c.env.WHATSAPP_VERIFY_TOKEN)) return c.text(c.req.query('hub.challenge') || '');
  return c.text('Forbidden', 403);
});
webhooks.post('/whatsapp', async (c) => {
  const raw = await c.req.text();
  if (!(await verifyHubSignature(raw, c.req.header('x-hub-signature-256'), c.env.WHATSAPP_APP_SECRET))) {
    await logInbound(c.env, 'whatsapp', 'webhook', false, raw, {}, undefined, isTestReq(c), 'Bad signature');
    throw new HttpError(401, 'Invalid signature');
  }
  const repo = new Repo(c.env.DB, 'WhatsApp', isTestReq(c));
  const ev = parseWebhook(JSON.parse(raw));
  const result = { statuses: 0, messages: 0, unmatched: 0 };
  const ORDER = ['sent', 'delivered', 'read'];
  for (const s of ev.statuses) {
    const row = await c.env.DB.prepare("SELECT data FROM docs WHERE type='comm' AND ref2=? AND COALESCE(json_extract(data,'$.waProvider'),'meta')='meta'").bind(s.id).first<{ data: string }>();
    if (!row) { result.unmatched++; continue; }
    const cm = JSON.parse(row.data);
    const cur = String(cm.waStatus || 'sent');
    if (s.status === 'failed') { cm.waStatus = 'failed'; cm.status = `Failed – ${s.error || 'WhatsApp delivery failed'}`; }
    else if (ORDER.indexOf(s.status) >= ORDER.indexOf(cur)) { cm.waStatus = s.status; cm.status = s.status[0].toUpperCase() + s.status.slice(1); }
    (cm.waEvents ||= []).push({ status: s.status, at: s.timestamp ? new Date(+s.timestamp * 1000).toISOString() : nowIso() });
    await repo.put('comm', cm);
    result.statuses++;
  }
  for (const m of ev.messages) {
    if (!(await firstTime(c.env, 'whatsapp', m.id))) continue;
    const lead = await repo.many<any>('lead', 'ref1=?', [normPhone(m.from)], 'created_at DESC');
    const l = lead.find((x) => x.status === 'Open') || lead[0];
    if (!l) { result.unmatched++; await notify(repo, { type: 'new', sev: 'info', text: `WhatsApp from unknown number +${m.from}${m.name ? ' (' + m.name + ')' : ''}: "${m.text.slice(0, 80)}"`, route: { page: 'leads', preset: 'all' }, roles: ['Centre Administrator', 'Admissions Head'] }); continue; }
    const id = await repo.newId('cm');
    await repo.put('comm', { id, lead: l.id, ch: 'WhatsApp', tpl: 'Inbound', text: m.text, at: m.timestamp ? new Date(+m.timestamp * 1000).toISOString() : nowIso(), status: 'Received', by: l.parent, waMsgId: m.id, inbound: true });
    if (l.avail?.s === 'Requested') { l.avail = { s: 'Replied', slot: null, text: m.text }; }
    addEv(l, 'msg', `WhatsApp received from parent: "${m.text.slice(0, 120)}"`, l.parent);
    await repo.put('lead', l);
    await notify(repo, { type: 'new', sev: 'info', text: `WhatsApp reply from ${l.parent} (${l.student}): "${m.text.slice(0, 80)}"`, route: { page: 'lead', id: l.id }, roles: ['Counsellor', 'Centre Administrator'], branch: l.branch, cslr: l.cslr });
    result.messages++;
  }
  await logInbound(c.env, 'whatsapp', 'webhook', true, raw, result, undefined, repo.isTest);
  return c.json({ ok: true, ...result });
});

// ------------------------------------------------------------------ Exotel
const exoAuth = (c: any) => {
  if (!c.env.EXOTEL_WEBHOOK_TOKEN || !safeEqual(c.req.query('token') || '', c.env.EXOTEL_WEBHOOK_TOKEN)) throw new HttpError(401, 'Invalid token');
  const allowed = String(c.env.EXOTEL_ALLOWED_IPS || '').split(',').map((x: string) => x.trim()).filter(Boolean);
  if (allowed.length && !isTestReq(c) && !allowed.includes(clientIp(c.req.raw))) throw new HttpError(403, 'Caller not allowed');
};
async function exoParams(c: any): Promise<Record<string, any>> {
  const q = c.req.query();
  if (c.req.method === 'GET') return q;
  const ct = c.req.header('content-type') || '';
  const raw = await c.req.text();
  const body = ct.includes('json') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw));
  return { ...q, ...body };
}

/** Passthru applet on the incoming-call flow: identifies the caller and pops the lead on screen. */
webhooks.all('/exotel/incoming', async (c) => {
  exoAuth(c);
  const p = await exoParams(c);
  const repo = new Repo(c.env.DB, 'Exotel', isTestReq(c));
  const from = String(p.CallFrom || p.From || '');
  const leads = await repo.many<any>('lead', 'ref1=?', [normPhone(from)], 'created_at DESC');
  const l = leads.find((x) => x.status === 'Open') || leads[0] || null;
  await c.env.DB.prepare('INSERT INTO call_events (call_sid,from_number,lead_id,staff_id,branch) VALUES (?,?,?,?,?)').bind(p.CallSid || null, from, l?.id || null, l?.cslr || null, l?.branch || null).run();
  if (l) {
    (l.pendingCalls ||= []).push({ sid: p.CallSid, at: nowIso(), dir: 'Incoming' });
    addEv(l, 'call', `Incoming call from ${from} (Exotel)`, 'Exotel');
    await repo.put('lead', l);
  }
  await logInbound(c.env, 'exotel', 'incoming.passthru', true, p, { lead: l?.id || null }, l?.id, repo.isTest);
  return c.text('OK', 200); // 200 lets the call continue in the Exotel flow
});

/** Status callback for click-to-call and for incoming calls (Connect applet). Logs the call on the lead. */
webhooks.all('/exotel/status', async (c) => {
  exoAuth(c);
  const p = await exoParams(c);
  const st = parseStatus(p);
  if (st.sid && !(await firstTime(c.env, 'exotel', st.sid))) return c.json({ ok: true, duplicate: true });
  const repo = new Repo(c.env.DB, 'Exotel', isTestReq(c));
  let l: any = p.lead ? await repo.get<any>('lead', String(p.lead)) : null;
  if (!l) {
    const other = String(p.Direction || '').includes('incoming') ? st.from : st.to;
    const ls = await repo.many<any>('lead', 'ref1=?', [normPhone(other)], 'created_at DESC');
    l = ls.find((x) => x.status === 'Open') || ls[0] || null;
  }
  if (!l) {
    await logInbound(c.env, 'exotel', 'call.status', true, p, { matched: false }, st.sid, repo.isTest);
    return c.json({ ok: true, matched: false });
  }
  const pending = (l.pendingCalls || []).find((x: any) => x.sid === st.sid);
  const incoming = pending?.dir === 'Incoming' || String(p.Direction || '').includes('incoming');
  const staffId = String(p.staff || pending?.by || l.cslr || '');
  const branchName = ((await repo.get<any>('branch', l.branch)) || {}).name || l.branch;
  const callId = await repo.newId('call');
  const first = !l.fc && !incoming && st.status === 'Completed';
  await repo.put('call', {
    id: callId, lead: l.id, dir: incoming ? 'Incoming' : 'Outgoing', from: incoming ? l.phone : 'LOF ' + branchName, to: incoming ? 'LOF ' + branchName : l.phone,
    at: nowIso(), dur: st.durationMin, status: st.status, outcome: st.status === 'Completed' ? 'Connected – add outcome' : 'No answer', notes: 'Logged automatically from Exotel',
    rec: st.recordingUrl, first, by: staffId, sid: st.sid, test: repo.isTest || undefined,
  });
  l.pendingCalls = (l.pendingCalls || []).filter((x: any) => x.sid !== st.sid);
  if (st.status === 'Completed' && !l.fc) l.fc = nowIso();
  if (st.status === 'Completed' && l.stage === 'New Lead') l.stage = 'Contacted';
  addEv(l, 'call', `${incoming ? 'Incoming' : 'Outgoing'} call ${st.status.toLowerCase()} · ${st.durationMin} min (Exotel)${st.recordingUrl ? ' · recording available' : ''}`, 'Exotel');
  await repo.put('lead', l);
  if (staffId) await notify(repo, { type: 'call', sev: 'info', text: `Call with ${l.parent} ${st.status.toLowerCase()} – add the call outcome for ${l.student}`, route: { page: 'lead', id: l.id }, roles: ['Counsellor', 'Centre Administrator'], branch: l.branch, cslr: staffId });
  await logInbound(c.env, 'exotel', 'call.status', true, p, { lead: l.id, call: callId }, l.id, repo.isTest);
  return c.json({ ok: true, lead: l.id, call: callId });
});

// ------------------------------------------------------------------ Razorpay
webhooks.post('/razorpay', async (c) => {
  const raw = await c.req.text();
  if (!(await razorpayVerifyWebhook(raw, c.req.header('x-razorpay-signature'), c.env.RAZORPAY_WEBHOOK_SECRET))) {
    await logInbound(c.env, 'razorpay', 'webhook', false, raw, {}, undefined, isTestReq(c), 'Bad signature');
    throw new HttpError(401, 'Invalid signature');
  }
  const body = JSON.parse(raw);
  const eventId = c.req.header('x-razorpay-event-id') || `${body.event}:${body.payload?.payment?.entity?.id || body.created_at}`;
  if (!(await firstTime(c.env, 'razorpay', eventId))) return c.json({ ok: true, duplicate: true });
  const repo = new Repo(c.env.DB, 'Payment gateway', isTestReq(c));
  let result: any = { ignored: body.event };
  if (body.event === 'payment_link.paid') {
    const pl = body.payload.payment_link.entity, pay = body.payload.payment.entity;
    const link = await c.env.DB.prepare('SELECT id FROM payment_links WHERE provider_ref=? OR id=?').bind(pl.id, pl.reference_id).first<any>();
    if (!link) result = { error: 'unknown link' };
    else {
      const methods: Record<string, string> = { upi: 'UPI', card: 'Card', netbanking: 'Bank transfer', wallet: 'Online' };
      result = await settleLink(c.env, repo, link.id, { amount: pay.amount / 100, txnRef: pay.id, method: methods[pay.method] || 'Online' });
      await dispatch(c.env, waitOf(c), [...(result.jobs || []), ...(result.paymentId ? [{ kind: 'erp_payment' as const, id: result.paymentId }] : [])]);
    }
  } else if (['payment_link.cancelled', 'payment_link.expired'].includes(body.event)) {
    const pl = body.payload.payment_link.entity;
    await c.env.DB.prepare("UPDATE payment_links SET status=? WHERE provider_ref=? AND status='created'").bind(body.event.split('.')[1], pl.id).run();
    result = { updated: body.event };
  }
  await logInbound(c.env, 'razorpay', body.event, true, raw, result, result.paymentId, repo.isTest);
  return c.json({ ok: true, ...result, payment: undefined, jobs: undefined });
});

// ------------------------------------------------------------------ Easebuzz (signed callback + independent transaction check)
async function easebuzzCallback(c: any, browserReturn: boolean) {
  const raw = await c.req.text();
  if (raw.length > 65536) throw new HttpError(413, 'Payment response is too large');
  const fields = Object.fromEntries(new URLSearchParams(raw));
  const logFields = Object.fromEntries(['txnid', 'amount', 'status', 'key', 'hash', 'easepayid', 'easebuzz_id', 'mode', 'productinfo'].filter(k => fields[k] !== undefined).map(k => [k, fields[k]]));
  if (!(await easebuzzVerifyResponse(c.env, fields))) {
    await logInbound(c.env, 'easebuzz', 'payment.callback', false, logFields, {}, undefined, false, 'Invalid response hash');
    throw new HttpError(401, 'Invalid Easebuzz response hash');
  }
  try {
    const result = await confirmEasebuzz(c.env, fields.txnid);
    await logInbound(c.env, 'easebuzz', 'payment.callback', true, logFields, { status: result.status, paymentId: result.paymentId }, result.link.id, !!result.link.is_test);
    if (!result.sandbox) await dispatch(c.env, waitOf(c), [...result.jobs, ...(result.paymentId ? [{ kind: 'erp_payment' as const, id: result.paymentId }] : [])]);
    if (browserReturn) return c.redirect('/webhooks/pay/return?link=' + encodeURIComponent(result.link.id), 303);
    return c.json({ ok: true, status: result.status });
  } catch (error: any) {
    await logInbound(c.env, 'easebuzz', 'payment.callback', false, logFields, {}, fields.txnid, false, error.message);
    throw error;
  }
}
webhooks.post('/easebuzz', c => easebuzzCallback(c, false));
webhooks.post('/easebuzz/return', c => easebuzzCallback(c, true));

// ------------------------------------------------------------------ Telr (transaction advice + customer return)
async function telrVerify(c: any, linkId: string, mockPaid: boolean) {
  const link = await c.env.DB.prepare('SELECT * FROM payment_links WHERE id=?').bind(linkId).first();
  if (!link) throw new HttpError(404, 'Unknown payment link');
  // A mock "paid" result is only ever honoured for test links or outside production
  if (mockPaid && !(link.is_test || c.env.APP_ENV !== 'production')) mockPaid = false;
  const repo = new Repo(c.env.DB, 'Payment gateway', !!link.is_test);
  const cfg = await repo.setting<any>('cfg');
  // Never trust the browser or the advice body alone: confirm with Telr server-to-server
  const mode = link.provider.endsWith('-mock') ? 'mock' : modeFor(c.env, cfg, 'telr');
  const st = await telrCheck({ env: c.env, mode }, link.provider_ref, mockPaid ? { amount: link.amount, currency: link.currency } : undefined);
  if (st.paid) {
    const r = await settleLink(c.env, repo, link.id, { amount: st.amount || link.amount, txnRef: st.txnRef, method: 'Card' });
    await dispatch(c.env, waitOf(c), [...((r as any).jobs || []), ...(r.paymentId ? [{ kind: 'erp_payment' as const, id: r.paymentId }] : [])]);
    return { link, status: 'paid', ...r, jobs: undefined };
  }
  if (st.final) await c.env.DB.prepare("UPDATE payment_links SET status=? WHERE id=? AND status='created'").bind(st.status, link.id).run();
  return { link, status: st.status };
}
webhooks.post('/telr', async (c) => {
  const p = Object.fromEntries(new URLSearchParams(await c.req.text())) as any;
  const linkId = p.tran_cartid || p.cart_id;
  if (!linkId) throw new HttpError(400, 'Missing cart id');
  const r = await telrVerify(c, linkId, isTestReq(c) && p.tran_status === 'A');
  await logInbound(c.env, 'telr', 'transaction.advice', true, p, { status: r.status, paymentId: (r as any).paymentId }, linkId, isTestReq(c));
  return c.text('OK');
});

/** Small page for parents (same look as the return page). */
const parentPage = (c: any, title: string, msg: string, status = 200) => {
  c.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  c.header('cache-control', 'no-store');
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as any)[ch]);
  return c.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:Arial,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;background:#f3f5f9;color:#1b2633"><div style="background:#fff;border:1px solid #e1e6ee;border-radius:10px;padding:28px;max-width:420px;text-align:center"><h1 style="font-size:18px;color:#1d3557;margin:0 0 6px">Lab of Future</h1><h2 style="font-size:16px;margin:0 0 10px">${esc(title)}</h2><p style="margin:0;line-height:1.5">${esc(msg)}</p></div></body>`, status);
};

/**
 * The payment link parents receive. Show settled, expired or replaced links in the CRM.
 * Redirect open links to the gateway's checkout.
 */
webhooks.get('/pay/l/:id', async (c) => {
  const id = c.req.param('id');
  let link = /^(TST-)?PL-[A-Z0-9]{6,20}$/.test(id) ? await c.env.DB.prepare('SELECT * FROM payment_links WHERE id=?').bind(id).first<any>() : null;
  if (!link) return parentPage(c, 'Payment link not found', 'We could not find this payment link. Please contact the centre.', 404);
  const repo = new Repo(c.env.DB, 'Payment gateway', !!link.is_test);
  const paidPage = (l: any) => parentPage(c, 'Payment already done', `A payment of ${money(l.amount, l.currency)} has already been made using this link${l.paid_at ? ` on ${new Date(l.paid_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Dubai' })}` : ''}. Thank you – nothing more is due on this link.`);
  if (link.status === 'paid') return paidPage(link);
  if (linkExpired(link)) {
    await c.env.DB.prepare("UPDATE payment_links SET status='expired' WHERE id=? AND status='created'").bind(link.id).run();
    link = { ...link, status: 'expired' };
  }
  if (link.status !== 'created') {
    return parentPage(c, 'Payment link expired', link.status === 'replaced'
      ? 'This payment link is no longer active – a newer link has been sent to you. Please use the latest link, or contact the centre.'
      : 'This payment link has expired. Please contact the centre for a new link.');
  }
  // Telr: confirm the order is still open (it may already be paid, or closed on Telr's side) before sending the parent there
  if (link.provider === 'telr') {
    try {
      const cfg = await repo.setting<any>('cfg');
      const st = await telrCheck({ env: c.env, mode: modeFor(c.env, cfg, 'telr', !!link.is_test), isTest: !!link.is_test }, link.provider_ref);
      if (st.paid) {
        const r: any = await settleLink(c.env, repo, link.id, { amount: st.amount || link.amount, txnRef: st.txnRef, method: 'Card' });
        await dispatch(c.env, waitOf(c), [...(r.jobs || []), ...(r.paymentId ? [{ kind: 'erp_payment' as const, id: r.paymentId }] : [])]);
        return paidPage({ ...link, paid_at: nowIso() });
      }
      if (st.final) return c.redirect(await reopenTelrOrder(c.env, repo, link), 302);
    } catch (e) { console.error('pay link check', link.id, e); }
  }
  return c.redirect(link.url, 302);
});

/** Customer lands here after Telr / Razorpay checkout. */
webhooks.get('/pay/return', async (c) => {
  const linkId = c.req.query('link') || '';
  const link = await c.env.DB.prepare('SELECT * FROM payment_links WHERE id=?').bind(linkId).first<any>();
  let msg = 'We could not find this payment.';
  if (link) {
    if (link.provider.startsWith('easebuzz')) {
      // Read the recorded result only. GET parameters cannot settle a payment.
      msg = link.status === 'paid'
        ? 'Payment confirmed. You can close this page.'
        : 'Your payment has not been confirmed. Please contact the centre if you completed checkout.';
    } else if (link.provider.startsWith('telr')) {
      const r = await telrVerify(c, linkId, c.req.query('mock') === '1' && link.provider.endsWith('-mock'));
      msg = r.status === 'paid' ? 'Thank you – your payment was received. A receipt will follow.' : r.status === 'created' ? 'Your payment is being confirmed. You may close this page.' : 'The payment was not completed. Please contact the centre.';
    } else {
      const fresh = await c.env.DB.prepare('SELECT status FROM payment_links WHERE id=?').bind(linkId).first<any>();
      msg = fresh?.status === 'paid' || c.req.query('razorpay_payment_link_status') === 'paid' ? 'Thank you – your payment was received. A receipt will follow.' : 'Your payment is being confirmed. You may close this page.';
    }
  }
  c.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  return c.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payment</title><body style="font-family:Arial,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;background:#f3f5f9;color:#1b2633"><div style="background:#fff;border:1px solid #e1e6ee;border-radius:10px;padding:28px;max-width:420px;text-align:center"><h1 style="font-size:18px;color:#1d3557;margin:0 0 8px">Lab of Future</h1><p>${msg}</p></div></body>`);
});

export { addAudit };
