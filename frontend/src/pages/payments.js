/* Collect payment, payment records, receipts, CSV export. */
let creatingPaymentLink = false;

function payOpen(e) {
  return instStatus(e).filter((r) => r.bal > 0.005);
}

function payUpto(e) {
  const un = payOpen(e);
  if (!un.length) return 0;
  const s = S.payInst && S.payInst.enr === e.id ? S.payInst.upto : 0;
  return s >= un[0].n ? s : un[0].n;
}

function paySum(e, upto) {
  return r2(
    payOpen(e)
      .filter((r) => r.n <= upto)
      .reduce((a, r) => a + r.bal, 0),
  );
}

function payAmtDefault(e) {
  const un = payOpen(e);
  return un.length ? paySum(e, payUpto(e)) : r2(e.total - e.paid);
}

function payInstTable(e) {
  const rows = instStatus(e),
    un = rows.filter((r) => r.bal > 0.005);
  if (rows.length < 2 || !un.length) return schedTable(rows, e.cur);
  const u = payUpto(e);
  return `<div class="tbl-wrap"><table class="tbl"><thead><tr><th style="width:56px">Pay</th><th>Instalment</th><th>Due</th><th class="r">Amount</th><th class="r">Paid</th><th class="r">Balance</th><th>Status</th></tr></thead><tbody>${rows
    .map((r) => {
      const open = r.bal > 0.005;
      return `<tr><td>${open ? `<input type="checkbox" data-change="payInst" data-n="${r.n}" aria-label="Pay instalment ${r.n} of ${rows.length}"${r.n <= u ? ' checked' : ''} style="width:18px;height:18px;cursor:pointer">` : ''}</td><td>${r.n} of ${rows.length} <span class="muted xs">(${r.pct}%)</span></td><td>${dayFmt(r.due)}</td><td class="r num">${money(r.amt, e.cur)}</td><td class="r num">${money(r.paid, e.cur)}</td><td class="r num">${money(r.bal, e.cur)}</td><td>${instB(r.st)}</td></tr>`;
    })
    .join(
      '',
    )}</tbody></table></div><div class="muted xs" style="margin-top:6px">Tick the instalments being paid – the amount below follows. Ticking a later instalment includes the unpaid ones before it.</div>`;
}
CHG.payInst = (el) => {
  const source = enrById(S.payPick);
  if (!source) return;
  const e = paymentEnrolment(source);
  const n = +el.dataset.n,
    upto = el.checked ? n : n - 1;
  S.payInst = { enr: e.id, upto };
  document.querySelectorAll('[data-change="payInst"]').forEach((c) => {
    c.checked = +c.dataset.n <= upto;
  });
  const a = document.querySelector('#payf [name=amt]');
  if (a) {
    const v = paySum(e, upto);
    a.value = v > 0 ? v : '';
    a.dispatchEvent(new Event('input', { bubbles: true }));
  }
};

CHG.payChannel = (el) => {
  const form = el.form;
  const online = el.value === 'online';
  S.payChannel = { enr: form.elements.id.value, value: el.value };
  form.querySelector('[data-payment-offline]').hidden = online;
  form.querySelector('[data-payment-offline] button').disabled = online;
  form.querySelector('[data-act="payLink"]').hidden = !online;
};

PAGES.payCollect = () => {
  const connected = !!window.LOF_API;
  const es = S.enr
    .filter(
      (e) =>
        !e.sandboxSource && inScope(e.branch) && e.status !== 'Withdrawn' && (S.paymentSandbox !== false || !e.test),
    )
    .map(paymentEnrolment)
    .filter((e) => e.total - e.paid > 0.005);
  const flt = listFilter(
    'due',
    [
      {
        h: 'Student',
        f: (e) => {
          const s = stuById(e.stu);
          return esc([s.first, s.last, s.id, e.id, ...s.parents.map((p) => p.name + ' ' + p.mobile)].join(' '));
        },
      },
      { h: 'Branch', f: (e) => esc(branchName(e.branch)) },
      { h: 'Programme', f: (e) => esc(PNAME(e.prog)) },
      { h: 'Enrolled', f: (e) => fD(e.date) },
    ],
    es,
  );
  const pick = es.find((e) => e.id === S.payPick);
  const selected = S.payPick && enrById(S.payPick);
  const completed = selected && !pick && inScope(selected.branch) && paymentEnrolment(selected).payStatus === 'Paid';
  const sandboxPaid = selected && (selected.uatFlow || S.checkoutPaid?.has(selected.id));
  let right = completed
    ? '<div role="status">' +
      (sandboxPaid
        ? emptyBox('Test enrolment paid in full', 'Open Payments → Records for the test receipt.')
        : emptyBox('Payment confirmed', 'The enrolment is paid in full. Open Payments → Records for the receipt.')) +
      '</div>'
    : emptyBox('Select an enrolment', 'Choose an enrolment with an outstanding balance to record a payment.');
  if (pick) {
    const s = stuById(pick.stu),
      out = r2(pick.total - pick.paid);
    const nr = (S.seq.rc[pick.branch] || 0) + 1;
    const channel = S.payChannel?.enr === pick.id ? S.payChannel.value : usesUatSandboxCheckout(pick) ? 'online' : 'offline';
    const online = connected && channel === 'online';
    const paymentChannel = connected
      ? F('Collect via', 'channel', { opts: [['online', 'Online payment link'], ['offline', 'Record payment received offline']], v: channel, chg: 'payChannel' })
      : '';
    const receipt = pick.test ? 'Assigned when recorded (test receipt)' : 'RC-' + pick.branch + '-26-' + String(nr).padStart(4, '0') + ' (auto)';
    const paymentFields = `${F('Payment method', 'method', { opts: S.cfg.pm, v: 'Card' })}${F('Payment reference', 'ref', { help: 'Card/UPI/bank reference. Required for non-cash.' })}${F('Transaction date', 'date', { t: 'date', v: TODAY, max: TODAY })}${F('Receipt number', 'rc', { v: receipt, dis: 1 })}`;
    const onlineButton = connected
      ? `<button class="btn primary" type="button" style="margin-top:12px" data-act="payLink" data-id="${esc(pick.id)}"${online ? '' : ' hidden'}${creatingPaymentLink ? ' disabled aria-busy="true"' : ''}>${ic('link')} ${creatingPaymentLink ? 'Creating link…' : S.paymentSandbox ? 'Create sandbox payment link' : 'Create payment link'}</button>`
      : '';
    right = `${dl([
      ['Student', `<a ${sgo(s.id)}>${esc(s.first + ' ' + s.last)}</a> <span class="mono muted">${s.id}</span>`],
      ['Branch', esc(branchName(pick.branch))],
      ['Enrolment / opportunity', pick.id + (pick.opp ? ' / ' + pick.opp : '')],
      ['Programme', esc(PNAME(pick.prog)) + ' · ' + esc(pick.pkg)],
      ['Original fee', money(pick.fee + pick.reg, pick.cur)],
      [
        'Approved discount',
        pick.disc ? '− ' + money(pick.disc, pick.cur) + ' (' + esc((pick.discInfo || {}).name || '') + ')' : '—',
      ],
      ['Tax (' + pick.taxPct + '%)', money(pick.tax, pick.cur)],
      ['Final payable', `<b>${money(pick.total, pick.cur)}</b>`],
      ['Paid so far', money(pick.paid, pick.cur)],
      ['Outstanding', `<b style="color:var(--crit)">${money(out, pick.cur)}</b>`],
      ['Payment term', esc(termName(pick.term))],
    ])}<div class="sec">Instalments</div>${payInstTable(pick)}<form id="payf" data-submit="pay" style="margin-top:14px"><input type="hidden" name="id" value="${esc(pick.id)}"><div class="fgrid">${F('Amount (' + pick.cur + ')', 'amt', { t: 'number', min: 0.01, step: '0.01', v: payAmtDefault(pick), req: 1 })}${paymentChannel}</div><div data-payment-offline${online ? ' hidden' : ''}><div class="fgrid" style="margin-top:12px">${paymentFields}</div><div class="row" style="margin-top:12px"><button class="btn primary" type="submit"${online ? ' disabled' : ''}>${connected ? 'Record payment' : 'Record payment (simulated)'}</button></div></div>${onlineButton}</form>`;
  }
  const hist = pick
    ? card(
        'Payment history – ' + esc(stuById(pick.stu).first),
        table(
          'ph2',
          [
            { h: 'Date', f: (p) => fDT(p.at) },
            { h: 'Receipt', f: (p) => `<a data-act="receipt" data-id="${p.id}" class="mono">${p.rc}</a>` },
            { h: 'Amount', f: (p) => money(p.amt, p.cur), r: 1 },
            { h: 'Method', f: paymentMethodLabel },
            { h: 'Reference', f: (p) => esc(p.ref) },
          ],
          paymentRecordsForView().filter((p) => p.stu === pick.stu && p.status !== 'Cancelled'),
          { all: 1 },
        ),
        { np: 1 },
      )
    : '';
  return (
    ph('Payment Collection', connected ? 'Create an online payment link or record a payment already received' : 'Record fees received at the front desk') +
    (connected ? '' : `<div class="banner">${ic('alert')}Payments recorded in the demo are simulated.</div>`) +
    `<div class="grid" style="grid-template-columns:minmax(260px,1fr) minmax(0,1.6fr)">${card(
      'Outstanding balances',
      es.length
        ? `${flt.bar ? `<div style="margin:-14px -14px 14px">${flt.bar}</div>` : ''}<div class="list" style="margin:-14px">${flt.rows
            .map((e) => {
              const s = stuById(e.stu);
              return `<div class="cl" style="cursor:pointer;${pick && pick.id === e.id ? 'background:var(--accent-soft)' : ''}" data-act="payPick" data-id="${e.id}"><span><b>${esc(s.first + ' ' + s.last)}</b><br><span class="muted xs">${esc(PNAME(e.prog))} · ${esc(branchName(e.branch))}</span></span><span class="num">${money(e.total - e.paid, e.cur)}</span></div>`;
            })
            .join('') || '<div class="empty">No balances match the filters.</div>'}</div>`
        : emptyBox('All fees collected', 'No outstanding balances in your branches.'),
    )}${card('Collect payment', right)}</div>` +
    (hist ? '<div style="height:14px"></div>' + hist : '')
  );
};
ACT.payPick = (d) => {
  S.payPick = d.id;
  render();
};
function payAmountIsValid(f, amt, e) {
  clearErrs(f);
  const out = r2(e.total - e.paid);
  if (!(amt > 0)) {
    setErr(f, 'amt', 'Enter an amount greater than zero');
    return false;
  }
  if (amt > out + 0.005) {
    setErr(f, 'amt', 'Amount exceeds the outstanding balance (' + money(out, e.cur) + ')');
    return false;
  }
  return true;
}
SUB.pay = (d, f) => {
  if (d.channel === 'online') return;
  const e = enrById(d.id), amt = +d.amt;
  if (!payAmountIsValid(f, amt, paymentEnrolment(e))) return;
  if (d.method !== 'Cash' && !String(d.ref).trim()) {
    setErr(f, 'ref', 'Reference is required for ' + d.method);
    return;
  }
  const p = addPay(
    S,
    e,
    amt,
    d.method,
    d.method === 'Cash' ? '—' : d.ref,
    d.date && d.date !== TODAY ? d.date : nowIso(),
    me().id,
  );
  const s = stuById(e.stu);
  const recorded = !window.LOF_API ? 'Payment recorded (simulated)' : e.test ? 'Test payment recorded' : 'Payment recorded';
  notify(
    'pay',
    'ok',
    recorded + ': ' + money(amt, e.cur) + ' – ' + s.first + ' ' + s.last + ', ' + d.method,
    { page: 'payRecords' },
    ['Reception', 'Centre Administrator', 'Management'],
    e.branch,
  );
  addAudit(recorded, p.id, money(amt, e.cur) + ' · ' + d.method + ' · ' + p.rc);
  render();
  openModal('receipt', { id: p.id });
  toast(recorded, 'ok');
};
MODALS.receipt = (m) => {
  const p = paymentRecordsForView().find((x) => x.id === m.id);
  if (!p) return { title: 'Receipt unavailable', size: 'sm2', body: 'The payment record is unavailable.' };
  const e = paymentEnrolment(enrById(p.enr)),
    s = stuById(p.stu);
  return {
    title: 'Receipt preview',
    size: 'sm2',
    foot: `<button class="btn" data-act="closeModal">Close</button><button class="btn primary" data-act="genReceipt" data-id="${p.id}">Generate receipt (simulated)</button>`,
    body: `<div class="rcpt"><h4>Lab of Future</h4><div class="muted sm">${esc(branchName(p.branch))} · Official receipt <span class="sim">Simulated</span></div><hr>${dl(
      [
        ['Receipt no.', `<span class="mono">${p.rc}</span>`],
        ['Date', fDT(p.at)],
        ['Student', esc(s.first + ' ' + s.last) + ' (' + s.id + ')'],
        ['Programme', esc(PNAME(e.prog))],
        ['Method', p.method + (p.ref && p.ref !== '—' ? ' · ' + esc(p.ref) : '')],
        ['Amount paid', `<b>${money(p.amt, p.cur)}</b>`],
        ['Balance after payment', money(Math.max(0, e.total - e.paid), e.cur)],
      ],
    )}<hr><div class="muted xs">Prototype receipt – not a valid tax document. Finance linkage to ERPNext Accounts is pending integration.</div></div>`,
  };
};
ACT.genReceipt = (d) => {
  const p = S.pay.find((x) => x.id === d.id);
  addAudit('Receipt generated (simulated)', p.id, p.rc);
  toast('Receipt ' + p.rc + ' generated (simulated). PDF download is not available in the prototype.', 'ok');
};
PAGES.payRecords = () => {
  const ps = paymentRecordsForView()
      .filter((p) => p.status !== 'Cancelled' && inScope(p.branch))
      .sort((a, b) => new Date(b.at) - new Date(a.at)),
    f = S.payF || '';
  const x = ps.filter((p) => !f || p.method === f);
  const seen = tableShown('pay', x); // the totals follow the filters of the list
  const tot = seen.filter((p) => p.status !== 'Cancelled').reduce((a, p) => a + toAED(p.amt, p.cur), 0);
  return (
    ph(
      'Payment Records',
      'All recorded payments',
      `<select data-change="payF" aria-label="Method"><option value="">All methods</option>${S.cfg.pm.map((m) => `<option${f === m ? ' selected' : ''}>${m}</option>`).join('')}</select><button class="btn" data-act="payCsv">Export CSV</button>`,
    ) +
    `<div class="sum"><div class="it"><small>Records</small><b>${seen.length}</b></div><div class="it"><small>Total collected (AED equivalent)</small><b>${Math.round(tot).toLocaleString('en-US')}</b></div><div class="it muted xs">INR converted at ${S.fx.INR} (rate pending business confirmation)</div></div>` +
    card(
      '',
      table(
        'pay',
        [
          { h: 'Payment', f: (p) => `<span class="mono">${p.id}</span>`, s: (p) => p.id },
          { h: 'Date', f: (p) => fDT(p.at), s: (p) => p.at },
          {
            h: 'Student',
            f: (p) => {
              const s = stuById(p.stu);
              return `<a ${sgo(s.id)}>${esc(s.first + ' ' + s.last)}</a>`;
            },
          },
          { h: 'Branch', f: (p) => esc(branchName(p.branch)) },
          { h: 'Enrolment', f: (p) => p.enr },
          { h: 'Programme', f: (p) => esc(PNAME(enrById(p.enr).prog)) },
          { h: 'Amount', f: (p) => money(p.amt, p.cur), r: 1, s: (p) => toAED(p.amt, p.cur) },
          { h: 'Method', nf: 1, f: paymentMethodLabel },
          { h: 'Reference', f: (p) => esc(p.ref) },
          { h: 'Receipt', f: (p) => `<a data-act="receipt" data-id="${p.id}" class="mono">${p.rc}</a>` },
          {
            h: 'Status',
            f: (p) =>
              bdg(p.status, p.status === 'Cancelled' ? 'crit' : 'info') +
              (p.cancel ? '<div class="muted xs">' + esc(p.cancel.reason) + '</div>' : ''),
          },
          { h: '', f: (p) => (window.payCancelBtn ? payCancelBtn(p) : '') },
        ],
        x,
        { ps: 12 },
      ),
      { np: 1 },
    )
  );
};

CHG.payF = (el) => {
  S.payF = el.value;
  render();
};
ACT.payCsv = () => {
  const ps = tableShown(
    'pay',
    paymentRecordsForView().filter((p) => inScope(p.branch) && (!S.payF || p.method === S.payF)),
  );
  openModal('csv', {
    name: 'payment-records',
    head: [
      'Payment',
      'Date',
      'Student',
      'Branch',
      'Enrolment',
      'Amount',
      'Currency',
      'Method',
      'Reference',
      'Receipt',
      'Status',
      'Cancellation reason',
    ],
    rows: ps.map((p) => [
      p.id,
      fDT(p.at),
      stuById(p.stu).first + ' ' + stuById(p.stu).last,
      branchName(p.branch),
      p.enr,
      p.amt,
      p.cur,
      p.method,
      p.ref,
      p.rc,
      p.status,
      p.cancel ? p.cancel.reason : '',
    ]),
  });
};
PAGES.receipts = () => {
  const ps = paymentRecordsForView()
    .filter((p) => inScope(p.branch))
    .sort((a, b) => new Date(b.at) - new Date(a.at));
  return (
    ph('Receipts', 'Receipts issued for recorded payments') +
    card(
      '',
      table(
        'rcp',
        [
          { h: 'Receipt no.', f: (p) => `<span class="mono">${p.rc}</span>` },
          { h: 'Date', f: (p) => fDT(p.at) },
          { h: 'Student', f: (p) => esc(stuById(p.stu).first + ' ' + stuById(p.stu).last) },
          {
            h: 'Amount',
            f: (p) => money(p.amt, p.cur) + (p.status === 'Cancelled' ? ' ' + bdg('Cancelled', 'crit') : ''),
            r: 1,
          },
          { h: 'Method', f: paymentMethodLabel },
          { h: '', f: (p) => `<button class="btn sm" data-act="receipt" data-id="${p.id}">Preview</button>` },
        ],
        ps,
        { ps: 12, fx: [{ h: 'Branch', f: (p) => esc(branchName(p.branch)) }] },
      ),
      { np: 1 },
    )
  );
};
MODALS.csv = (m) => {
  const esc2 = (v) => {
    v = String(v == null ? '' : v);
    return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  };
  const t = [m.head]
    .concat(m.rows)
    .map((r) => r.map(esc2).join(','))
    .join('\n');
  return {
    title: 'CSV export – ' + m.name,
    size: 'lg',
    foot: `<button class="btn" data-act="closeModal">Close</button><button class="btn primary" data-act="copyCsv">Copy CSV</button>`,
    body: `<p class="muted sm">Downloads are disabled inside the prototype viewer, so the export is shown here. Copy it into a spreadsheet.</p><textarea id="csvtxt" readonly rows="12" style="width:100%;font-family:var(--f-mono);font-size:12px;border:1px solid var(--line);border-radius:6px;background:var(--panel2);padding:8px">${esc(t)}</textarea>`,
  };
};
ACT.copyCsv = () => {
  const t = $('#csvtxt');
  t.select();
  navigator.clipboard
    ? navigator.clipboard.writeText(t.value).then(
        () => toast('CSV copied', 'ok'),
        () => toast('Press Ctrl/Cmd+C to copy the selected text', 'warn'),
      )
    : toast('Press Ctrl/Cmd+C to copy the selected text', 'warn');
};
