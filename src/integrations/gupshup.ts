import type { NewLeadInput } from '../domain/core';
import { HttpError, type Env } from '../types';
import { callApi, logMock, redact } from './base';
import { waNumber, type WaCtx } from './whatsapp';

/** Maps the JSON posted by the API node after the WhatsApp Flow is submitted. */
export function parseGupshupSubmission(body: unknown): { id: string; input: NewLeadInput } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Expected a JSON object');
  const fields = body as Record<string, unknown>;
  const field = (key: string, max: number, required = false) => {
    const raw = fields[key];
    if (raw !== undefined && typeof raw !== 'string') throw new HttpError(400, `${key} must be a string`);
    const value = raw?.trim() || '';
    if (required && !value) throw new HttpError(400, `${key} is required`);
    if (value.length > max) throw new HttpError(400, `${key} must be at most ${max} characters`);
    return value;
  };
  const consent = (key: string) => {
    const value = fields[key];
    if (value !== undefined && typeof value !== 'boolean') throw new HttpError(400, `${key} must be a boolean`);
    return value === true;
  };

  const id = field('submission_id', 512, true);
  const phone = field('phone', 16, true);
  if (!/^\+?[1-9]\d{6,14}$/.test(phone)) throw new HttpError(400, 'phone must include the country code and contain 7 to 15 digits');
  const email = field('email', 160);
  if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw new HttpError(400, 'Enter a valid e-mail address');

  return {
    id,
    input: {
      student: field('student', 120, true), parent: field('parent', 120, true),
      phone: phone.startsWith('+') ? phone : '+' + phone, email,
      branch: field('branch', 60, true), prog: field('prog', 60, true), src: 'WhatsApp',
      school: field('school', 160), grade: field('grade', 40), notes: field('notes', 2000), camp: field('campaign', 120),
      wa: consent('wa_consent'), em: consent('email_consent'),
      external: { gupshup: { submissionId: id } },
    },
  };
}

export function gupshupTemplateIds(value: string | undefined): Record<string, string> {
  if (!value?.trim()) return {};
  const message = 'GUPSHUP_TEMPLATE_IDS must map CRM template IDs to quoted Gupshup template IDs';
  let ids: unknown;
  try { ids = JSON.parse(value); } catch { throw new Error(message); }
  if (!ids || typeof ids !== 'object' || Array.isArray(ids) ||
      Object.values(ids).some((id) => typeof id !== 'string' || !/^\d+$/.test(id))) {
    throw new Error(message);
  }
  return ids as Record<string, string>;
}

const deliveryStatuses = new Set(['SENT', 'DELIVERED', 'READ', 'FAILED']);

/** Enterprise delivery events can arrive as JSON or as JSON in the form's response field. */
export function parseGupshupDelivery(raw: string, contentType: string, env: Env) {
  let json = raw;
  if (contentType.includes('application/x-www-form-urlencoded')) {
    json = new URLSearchParams(raw).get('response') || '';
  } else if (!contentType.includes('application/json')) {
    throw new HttpError(415, 'Expected a Gupshup JSON or form-encoded callback');
  }
  const payload: unknown = JSON.parse(json);
  if (!payload || typeof payload !== 'object') throw new HttpError(400, 'Invalid Gupshup delivery event');

  const recipient = waNumber(env.GUPSHUP_DELIVERY_TEST_PHONE || '');
  const secrets = [env.GUPSHUP_DELIVERY_WEBHOOK_SECRET, env.GUPSHUP_API_TOKEN, env.GUPSHUP_WEBHOOK_SECRET];
  const clean = (value: unknown, size: number) => typeof value === 'string' || typeof value === 'number'
    ? redact(String(value).replace(/\s+/g, ' ').trim(), secrets).slice(0, size) : '';
  const events = new Map<string, { eventId: string; messageId: string; status: string; timestamp: string; cause: string; code: string; metaCode: string; metaMessage: string }>();
  for (const item of Array.isArray(payload) ? payload : [payload]) {
    if (!item || typeof item !== 'object') continue;
    const { channel, externalId, eventType, destAddr, eventTs, cause, errorCode, metaErrorCode, metaErrorMessage } = item as Record<string, unknown>;
    if (channel !== 'WHATSAPP' || typeof eventType !== 'string' || !deliveryStatuses.has(eventType)) continue;
    if (typeof externalId !== 'string' || !/^[\w.-]{1,200}$/.test(externalId)) continue;
    if (recipient && waNumber(String(destAddr ?? '')) !== recipient) continue;
    const timestamp = clean(eventTs, 32);
    const eventId = `${externalId}:${eventType}:${timestamp}`;
    events.set(eventId, {
      eventId, messageId: externalId, status: eventType, timestamp,
      cause: clean(cause, 160), code: clean(errorCode, 32),
      metaCode: clean(metaErrorCode, 32), metaMessage: clean(metaErrorMessage, 200),
    });
  }
  return [...events.values()];
}

export async function sendGupshupTemplate(
  w: WaCtx, to: string, templateId: string, ref: string,
  { approvedBody, interactive = true }: { approvedBody?: string; interactive?: boolean } = {},
): Promise<{ id: string }> {
  const phone = waNumber(to);
  if (!/^[1-9]\d{6,14}$/.test(phone)) throw new Error('Gupshup requires an international phone number');
  const body = new URLSearchParams({
    send_to: phone, msg_type: 'text', userid: w.env.GUPSHUP_CLIENT_ID?.trim() || '',
    auth_scheme: 'plain', v: '1.1', format: 'json', method: 'SendMessage',
    isHSM: 'true', isTemplate: String(interactive), linkTrackingEnabled: 'true', msg_id: ref, whatsAppTemplateId: templateId,
  });
  const message = typeof approvedBody === 'string' ? approvedBody.trim() : '';
  if (message && message !== 'Message text is supplied by the approved Gupshup template.') body.set('msg', message);
  if (w.mode === 'mock') {
    const id = 'gupshup.MOCK.' + ref;
    await logMock(w.env, 'gupshup', 'messages.send', Object.fromEntries(body), { response: { id, status: 'success' } }, ref, w.isTest);
    return { id };
  }
  const token = w.env.GUPSHUP_API_TOKEN?.trim();
  if (!body.get('userid') || !token) throw new Error('Set GUPSHUP_CLIENT_ID and GUPSHUP_API_TOKEN before sending');
  const result = await callApi(w.env, {
    integration: 'gupshup', operation: 'messages.send', method: 'POST',
    url: 'https://mediaapi.smsgupshup.com/GatewayAPI/rest',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    body, ref, secrets: [token],
    acceptResponse: (json) => json?.response?.status === 'success' &&
      typeof json.response.id === 'string' && !!json.response.id.trim(),
  }, w.isTest);
  if (!result.ok) {
    if (!result.status || result.status >= 500) throw new Error('Gupshup send could not be confirmed');
    if (result.status >= 200 && result.status < 300) throw new Error('Gupshup rejected the message or returned an invalid acknowledgement');
    throw new Error(`Gupshup send failed (HTTP ${result.status})`);
  }
  return { id: result.json.response.id.trim() };
}

/** Payment templates are configured separately from the CRM's general message templates. */
export function gupshupPaymentTemplates(env: Env, sandbox: boolean): { id: string; label: string; testOnly?: true }[] {
  const templates = new Map<string, string>();
  const defaultId = env.GUPSHUP_PAYMENT_TEMPLATE_ID?.trim();
  if (defaultId) templates.set(defaultId, 'Payment link');
  if (env.GUPSHUP_PAYMENT_TEMPLATES?.trim()) {
    const error = new HttpError(503, 'GUPSHUP_PAYMENT_TEMPLATES must be a JSON object mapping template labels to IDs.');
    let config: unknown;
    try { config = JSON.parse(env.GUPSHUP_PAYMENT_TEMPLATES); } catch { throw error; }
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw error;
    for (const [label, id] of Object.entries(config)) {
      if (!label.trim() || typeof id !== 'string' || !id.trim()) throw error;
      templates.set(id.trim(), label.trim());
    }
  }
  const options: { id: string; label: string; testOnly?: true }[] = Array.from(templates, ([id, label]) => ({ id, label }));
  const testId = env.GUPSHUP_PAYMENT_SANDBOX_TEST_TEMPLATE_ID?.trim();
  if (sandbox && testId) {
    if (!/^\d+$/.test(testId)) throw new HttpError(503, 'The sandbox Gupshup test template must have a numeric Enterprise template ID.');
    if (!templates.has(testId)) options.push({ id: testId, label: 'Gupshup test message', testOnly: true });
  }
  return options;
}

/** The Self-Serve payment template has one body variable containing the complete checkout URL. */
export async function sendGupshupPaymentLink(env: Env, to: string, url: string, templateId: string, linkId: string, isTest: boolean) {
  const app = env.GUPSHUP_PAYMENT_APP_NAME?.trim();
  const source = waNumber(env.GUPSHUP_PAYMENT_SOURCE || '');
  const token = env.GUPSHUP_PAYMENT_APP_TOKEN?.trim();
  const key = env.GUPSHUP_PAYMENT_API_KEY?.trim();
  const credential = token || key;
  if (!app || !/^[1-9]\d{6,14}$/.test(source) || !credential) {
    throw new HttpError(503, 'Configure the Gupshup payment app, sender number and app credential.');
  }
  const body = new URLSearchParams({
    channel: 'whatsapp', source, destination: to, 'src.name': app,
    template: JSON.stringify({ id: templateId, params: [url] }),
  });
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : { apikey: credential };
  const result = await callApi(env, {
    integration: 'gupshup', operation: 'payment-link.send', method: 'POST',
    url: 'https://api.gupshup.io/wa/api/v1/template/msg',
    headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded' },
    body, ref: linkId, secrets: [token, key],
    acceptResponse: (reply) => ['submitted', 'success'].includes(reply?.status) &&
      typeof reply.messageId === 'string' && !!reply.messageId.trim(),
  }, isTest);
  if (!result.ok) {
    const message = !result.status || result.status >= 500
      ? 'Gupshup did not confirm acceptance. Check the integration log before trying again.'
      : 'Gupshup rejected the payment message. Check the payment template, sender and app credential in the integration log.';
    throw new HttpError(502, message);
  }
  return result.json.messageId.trim() as string;
}
