import { afterEach, expect, it, vi } from 'vitest';
import { calcFee, dayKey } from '../../src/domain/core';
import { UAT_FLOW, UAT_LMS_URL } from '../../src/domain/uat-policy';
import { ParentIdentities } from '../../src/domain/parent-identities';
import { easebuzzResponseHash } from '../../src/integrations/easebuzz';
import { Repo } from '../../src/lib/db';
import type { Change } from '../../src/sync/sync';
import { doc, setup, stubFetch, USERS } from '../helpers/app';

afterEach(() => vi.unstubAllGlobals());

const environments = [
  { name: 'UAT with full payment', appEnv: 'staging', endpoint: UAT_LMS_URL, allowlisted: undefined, lmsBranch: 'AW', term: 'PT1' },
  { name: 'local UAT with instalments', appEnv: 'development', endpoint: 'https://alternate.lms.test/crm_api.php', allowlisted: 'https://alternate.lms.test/crm_api.php', lmsBranch: 'TEST-CENTRE', term: 'PT3' },
];

it.each(environments.flatMap((env) => [
  { ...env, studentMode: 'existing', newStudent: false },
  { ...env, studentMode: 'new', newStudent: true },
]))('settles the enrolment once for a $studentMode walk-in student in $name', async ({ appEnv, endpoint, allowlisted, lmsBranch, term, newStudent }) => {
  const t = await setup({
    APP_ENV: appEnv, INTEGRATION_MODE: 'auto', EASEBUZZ_ENV: 'test', LMS_URL: endpoint, LMS_UAT_URL: allowlisted,
    EASEBUZZ_KEY: 'fixture-key', EASEBUZZ_SALT: 'fixture-salt',
    GUPSHUP_PAYMENT_APP_NAME: 'fixture-payment-app', GUPSHUP_PAYMENT_SOURCE: '+919876543211',
    GUPSHUP_PAYMENT_TEMPLATE_ID: 'fixture-payment-template', GUPSHUP_PAYMENT_APP_TOKEN: 'fixture-payment-app-token',
    GUPSHUP_CLIENT_ID: '2000000000', GUPSHUP_API_TOKEN: 'fixture-enterprise-token',
  });
  const repo = new Repo(t.env.DB);
  const branch = { ...await doc(t, 'branch', 'BLR'), id: 'MUM-01', name: 'Mumbai Test Centre', cur: 'INR' };
  await repo.put('branch', branch);
  const today = dayKey(new Date());
  const fee = {
    id: 'FEE-UAT-REGRESSION', branch: branch.id, prog: branch.programs[0], pkg: 'Test checkout package', cur: 'INR',
    amt: 100, tax: 0, extra: { amt: 0 }, from: today, active: true,
  };
  await repo.put('fee', fee);
  await t.setCfg((cfg) => {
    cfg.integ.pay.on = true;
    cfg.integ.wa.on = true;
    cfg.integ.erp.on = true;
    cfg.integ.lms.on = true;
    cfg.lms.confirmed = true;
    cfg.lms.packages = { [fee.prog]: { [fee.pkg]: { track: 'TEST-TRACK', credits: ['TEST-CREDIT'] } } };
  });
  const student = {
    id: 'LOF-26-000801', first: 'UAT', last: 'Learner', dob: '2014-02-02', branch: branch.id, status: 'Active',
    email: 'uat.student@example.com', fam: 'FAM-26-0801',
    parents: [{ name: 'UAT Parent', email: 'uat.parent@example.com', mobile: '+919876543210' }],
  };
  if (!newStudent) {
    const identities = new ParentIdentities(repo);
    expect(await identities.assign(student.parents)).toBeUndefined();
    await repo.putMany([{ type: 'student', doc: student }], identities.statements);
  }
  const enrollment = {
    id: 'EN-26-0801', stu: student.id, branch: branch.id, prog: fee.prog, pkg: fee.pkg, date: today,
    term, total: calcFee(fee, null, newStudent, branch).total, sandboxCheckout: true,
  };
  const changes: Change[] = [{ coll: 'enr', id: enrollment.id, op: 'upsert', doc: enrollment }];
  if (newStudent) changes.push({ coll: 'students', id: student.id, op: 'upsert', doc: student });
  const token = await t.login(USERS.admin);
  const register = () => t.call('PUT', '/api/v1/sync', { token, body: { changes } });
  expect((await register()).status).toBe(409);
  await t.setCfg((cfg) => { cfg.lms.branchMap[branch.id] = lmsBranch; });
  t.env.EASEBUZZ_ENV = 'prod';
  expect((await register()).status).toBe(409);
  expect(await doc(t, 'enrollment', enrollment.id)).toBeNull();
  t.env.EASEBUZZ_ENV = 'test';
  Object.assign(changes[0], { doc: { ...enrollment, sandboxCheckout: undefined } });
  const bootstrap = await t.call('GET', '/api/v1/bootstrap', { token });
  expect(bootstrap.body.server.payments.uatCheckoutBranches).toContain(branch.id);

  const lmsRequests: any[] = [];
  const checkoutAmounts = new Map<string, string>();
  const lmsUrl = new RegExp('^' + endpoint.replaceAll('.', '\\.') + '$');
  const { calls } = stubFetch([
    [/^https:\/\/mediaapi\.smsgupshup\.com\/GatewayAPI\/rest$/, () => ({
      json: { response: { status: 'success', id: 'fixture-enterprise-message-id' } },
    })],
    [/^https:\/\/api\.gupshup\.io\/wa\/api\/v1\/template\/msg$/, () => ({
      status: 202, json: { status: 'submitted', messageId: 'fixture-gupshup-payment-id' },
    })],
    [/^https:\/\/testpay\.easebuzz\.in\/payment\/initiateLink$/, ({ body }) => {
      const params = new URLSearchParams(body);
      checkoutAmounts.set(params.get('txnid')!, params.get('amount')!);
      return { json: { status: 1, data: 'fixture-checkout' } };
    }],
    [/^https:\/\/testdashboard\.easebuzz\.in\/transaction\/v2\/retrieve$/, ({ body }) => {
      const txnid = new URLSearchParams(body).get('txnid')!;
      return { json: { status: true, msg: [{
        txnid, status: 'success', amount: checkoutAmounts.get(txnid), currency: 'INR', easepayid: 'fixture-' + txnid, mode: 'UPI',
      }] } };
    }],
    [lmsUrl, ({ body }) => {
      const request = JSON.parse(body);
      if (request.wsfunction === 'local_lofplatform_erp_catalogue') {
        return { json: { tracks: [{ code: 'TEST-TRACK', credits: [{ code: 'TEST-CREDIT' }] }] } };
      }
      lmsRequests.push(request);
      return { json: { accepted: true, inboxid: 123, warnings: [] } };
    }],
  ]);
  const registered = await register();
  expect(registered.status, registered.text).toBe(200);
  const order = await doc(t, 'enrollment', enrollment.id);
  expect(order).toMatchObject({ stu: student.id, newStu: newStudent, paid: 0, payStatus: 'Unpaid', test: true, uatFlow: UAT_FLOW, uatCheckout: true });
  expect(order).not.toHaveProperty('sandboxSource');
  expect(order).not.toHaveProperty('sandboxCheckout');
  expect(await doc(t, 'moodle_sync', order.ms)).toMatchObject({ status: 'Awaiting Payment', test: true });
  const overlapping = await t.call('POST', '/api/v1/lms/enrolment-check', { token, body: {
    branch: branch.id, prog: fee.prog, pkg: fee.pkg, studentId: student.id,
  } });
  expect(overlapping.status, overlapping.text).toBe(409);
  expect(overlapping.body).toMatchObject({
    error: expect.stringContaining('Credits already purchased or reserved'),
    details: { code: 'duplicatecredit' },
  });
  const startCheckout = (amount: number) => t.call('POST', '/api/v1/payments/links', { token, body: { enrollmentId: enrollment.id, amount } });
  const amount = order.sched[0].amt;
  const link = await startCheckout(amount);
  expect(link.status, link.text).toBe(201);
  expect(link.body).toMatchObject({ enrollmentId: enrollment.id, sandbox: true });
  expect(link.body.url).toBe(t.env.APP_BASE_URL + '/webhooks/pay/l/' + link.body.id);
  expect(Date.parse(link.body.expiresAt) - Date.now()).toBeGreaterThan(14.9 * 60_000);
  expect(Date.parse(link.body.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  const openCheckout = () => t.call('GET', '/webhooks/pay/l/' + link.body.id);
  const redirect = await openCheckout();
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get('Location')).toBe('https://testpay.easebuzz.in/pay/fixture-checkout');
  await t.sql('UPDATE payment_links SET created_at=?,expires_at=? WHERE id=?',
    new Date(Date.now() - 12 * 60_000).toISOString(), new Date(Date.now() + 3 * 60_000).toISOString(), link.body.id);
  expect((await startCheckout(amount)).body.id).toBe(link.body.id);
  const history = (auth = token) => t.call('GET', '/api/v1/payments/link-list?q=' + link.body.id, { token: auth });
  const pending = await history();
  expect(pending.status).toBe(200);
  expect(pending.body).toMatchObject({ total: 1, items: [{
    id: link.body.id, sandbox: true, status: 'created', enrollment: enrollment.id, student: 'UAT Learner',
    parent: 'UAT Parent', createdBy: 'Vikram Sethi', sendHistory: [],
  }] });
  expect((await history(await t.login(USERS.hassan))).body).toMatchObject({ total: 0, items: [] });
  expect(lmsRequests).toHaveLength(0);
  expect(await repo.count('enrollment', 'ref1=?', [student.id])).toBe(1);

  const whatsapp = `/api/v1/payments/links/${link.body.id}/whatsapp`;
  expect((await t.call('GET', whatsapp, { token })).body).toEqual({
    mobile: '+919876543210', templates: [{ id: 'fixture-payment-template', label: 'Payment link' }],
  });
  expect((await t.call('POST', whatsapp, { token, body: { mobile: '+919876543212' } })).status).toBe(409);
  expect(calls.filter(({ url }) => url.includes('api.gupshup.io'))).toHaveLength(0);
  expect((await t.call('POST', whatsapp, { token, body: { mobile: '+919876543210' } })).body)
    .toEqual({ ok: true, messageId: 'fixture-gupshup-payment-id' });
  const gupshupCalls = calls.filter(({ url }) => url.includes('api.gupshup.io'));
  expect(gupshupCalls).toHaveLength(1);
  const submitted = new URLSearchParams(gupshupCalls[0].body);
  expect(gupshupCalls[0].headers.authorization).toBe('Bearer fixture-payment-app-token');
  expect(submitted.get('destination')).toBe('919876543210');
  expect(JSON.parse(submitted.get('template')!)).toEqual({ id: 'fixture-payment-template', params: [redirect.headers.get('Location')] });
  expect((await history()).body.items[0].sendHistory).toMatchObject([
    { via: 'WhatsApp', to: '+919876543210', status: 'Accepted by Gupshup' },
  ]);

  const sandboxTemplateId = '1234567890';
  t.env.GUPSHUP_PAYMENT_SANDBOX_TEST_TEMPLATE_ID = sandboxTemplateId;
  expect((await t.call('GET', whatsapp, { token })).body.templates).toContainEqual({
    id: sandboxTemplateId, label: 'Gupshup test message', testOnly: true,
  });
  const sandboxSend = await t.call('POST', whatsapp, {
    token, body: { mobile: '+919876543210', templateId: sandboxTemplateId },
  });
  expect(sandboxSend.body).toEqual({ ok: true, messageId: 'fixture-enterprise-message-id' });
  const enterpriseCalls = calls.filter(({ url }) => url.includes('mediaapi.smsgupshup.com'));
  expect(enterpriseCalls).toHaveLength(1);
  const enterpriseForm = new URLSearchParams(enterpriseCalls[0].body);
  expect(enterpriseForm.get('send_to')).toBe('919876543210');
  expect(enterpriseForm.get('whatsAppTemplateId')).toBe(sandboxTemplateId);
  expect(enterpriseForm.get('isTemplate')).toBe('false');
  expect(enterpriseCalls[0].body).not.toContain(encodeURIComponent(redirect.headers.get('Location')!));

  await t.sql('UPDATE payment_links SET expires_at=? WHERE id=?', new Date(Date.now() - 3000).toISOString(), link.body.id);
  expect((await history()).body.items[0].status).toBe('expired');
  expect((await t.call('GET', `/api/v1/payments/links/${link.body.id}/status`, { token })).body.status).toBe('expired');
  expect((await openCheckout()).text).toContain('Payment link expired');

  const callback = async (id: string, paid: number) => {
    const fields = { txnid: id, key: t.env.EASEBUZZ_KEY!, status: 'success', amount: paid.toFixed(2) };
    const hash = await easebuzzResponseHash(fields, t.env.EASEBUZZ_SALT!);
    return t.call('POST', '/webhooks/easebuzz', {
      raw: new URLSearchParams({ ...fields, hash }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
  };
  expect((await callback(link.body.id, amount)).status).toBe(200);
  expect((await callback(link.body.id, amount)).status).toBe(200);
  const branchReceipt = expect.stringMatching(/^RC-MUM-01-26-\d{4,}$/);
  expect((await history()).body).toMatchObject({ total: 1, items: [{ sandbox: true, status: 'paid', receipt: branchReceipt }] });
  expect(await doc(t, 'enrollment', enrollment.id)).toMatchObject({ paid: amount, payStatus: term === 'PT1' ? 'Paid' : 'Partially paid' });
  expect(await repo.many('payment', 'ref1=?', [enrollment.id])).toEqual([expect.objectContaining({
    enr: enrollment.id, stu: student.id, test: true, rc: branchReceipt,
    gateway: expect.objectContaining({ provider: 'easebuzz-test' }),
  })]);
  expect(lmsRequests).toEqual([expect.objectContaining({
    reference: enrollment.id, student_id: student.id, branch: lmsBranch,
    parent_id: expect.stringMatching(newStudent ? /^TST-PAR-/ : /^PAR-/),
    items: [expect.objectContaining({ track: 'TEST-TRACK', credits: ['TEST-CREDIT'] })],
  })]);
  expect(await doc(t, 'moodle_sync', order.ms)).toMatchObject({ status: 'Success', deliveryMode: 'live', response: { inboxid: 123 } });
  if (term === 'PT3') {
    const offline = { id: 'PY-26-0801', enr: enrollment.id, amt: order.sched[1].amt, method: 'Cash' };
    const recorded = await t.call('PUT', '/api/v1/sync', {
      token,
      body: { changes: [{ coll: 'pay', id: offline.id, op: 'upsert', doc: offline }] },
    });
    expect(recorded.status, recorded.text).toBe(200);
    const payment = await doc(t, 'payment', offline.id);
    expect(payment).toMatchObject({
      ...offline, test: true, status: 'Recorded', rc: 'RC-TEST-' + offline.id,
    });
    expect(payment).not.toHaveProperty('gateway');
    expect(payment).not.toHaveProperty('erp');
    expect(await doc(t, 'enrollment', enrollment.id)).toMatchObject({ paid: amount + offline.amt, payStatus: 'Partially paid' });
    expect(lmsRequests).toHaveLength(1);

    const remaining = order.sched[2].amt;
    const balance = await startCheckout(remaining);
    expect(balance.status, balance.text).toBe(201);
    expect((await callback(balance.body.id, remaining)).status).toBe(200);
    expect(await doc(t, 'enrollment', enrollment.id)).toMatchObject({ paid: enrollment.total, payStatus: 'Paid' });
    expect(lmsRequests).toHaveLength(1);
  }
  if (newStudent) expect(await doc(t, 'student', student.id)).toMatchObject({ ...student, fam: 'FAM-' + student.id, test: true });
  else expect(await doc(t, 'student', student.id)).toEqual(student);
  const explicitSends = [...gupshupCalls, ...enterpriseCalls];
  expect(calls.filter((call) => call.url !== endpoint && !/easebuzz\.in/.test(call.url) && !explicitSends.includes(call))).toEqual([]);

  t.env.APP_ENV = 'production';
  expect((await history()).body).toMatchObject({ total: 0, items: [] });
});
