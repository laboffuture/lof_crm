/* Accounts: one read-only view for the accounts team – course payments with their tax, cancelled transactions and
   refunds, Item Sell invoices, and the tax summary (CGST / SGST / VAT), with invoice and receipt downloads and an
   Excel export. The data comes from /api/v1/accounts (worked out on the server, the same as the invoices). */
RES_LABEL.accounts = 'Accounts view';
(function () {
  const tabs = [['accounts', 'Accounts', 'wallet', 'accounts']];
  GROUPS.splice(1, 0, { id: 'acc', label: 'Accounts', icon: 'wallet', tabs });
  NAV.splice(1, 0, ['Accounts', tabs]);
})();
Object.assign(ACCESS, { accounts: ['accounts', 'V'] });

// The accounts team starts on (and only has) the Accounts view
const isAccountsRole = () => me().role === 'Accounts';
const _accDash = PAGES.dashboard;
PAGES.dashboard = function (rt) {
  if (!isAccountsRole()) return _accDash(rt);
  S.route = { page: 'accounts' };
  try {
    window.history.replaceState(
      null,
      '',
      window.location.pathname + window.location.search + routeHash('accounts', {}),
    );
  } catch (e) {}
  return PAGES.accounts(S.route);
};

const accP2 = (n) => String(n).padStart(2, '0');
const accDay = (d) => d.getFullYear() + '-' + accP2(d.getMonth() + 1) + '-' + accP2(d.getDate());
function accRange(k) {
  const t = new Date(),
    y = t.getFullYear(),
    m = t.getMonth();
  if (k === 'today') return [accDay(t), accDay(t)];
  if (k === 'last') return [accDay(new Date(y, m - 1, 1)), accDay(new Date(y, m, 0))];
  if (k === 'fy') {
    const s = m >= 3 ? y : y - 1; // Indian financial year: April to March
    return [s + '-04-01', accDay(t)];
  }
  return [accDay(new Date(y, m, 1)), accDay(t)];
}
const ACC = (window.ACC = window.ACC || {
  tab: 'pay',
  f: { branch: '', from: accRange('month')[0], to: accRange('month')[1], preset: 'month' },
  data: null,
  key: '',
  loading: false,
  err: '',
});
const accKey = () => JSON.stringify([ACC.f.branch, ACC.f.from, ACC.f.to]);
function accLoad(force) {
  const key = accKey();
  if (ACC.loading || (!force && ACC.key === key && (ACC.data || ACC.err))) return;
  ACC.loading = true;
  ACC.err = '';
  ACC.key = key;
  const q = ['from', 'to', 'branch']
    .filter((k) => ACC.f[k])
    .map((k) => k + '=' + encodeURIComponent(ACC.f[k]))
    .join('&');
  req('GET', '/accounts' + (q ? '?' + q : ''))
    .then((r) => {
      ACC.data = r;
    })
    .catch((e) => {
      ACC.err = e.message;
    })
    .then(() => {
      ACC.loading = false;
      if (S.route.page === 'accounts') render();
    });
}

// ---- collections due: instalments to be paid, due up to a day (today … end of next month) --------------
function accDueEnd(k) {
  const t = new Date(),
    y = t.getFullYear(),
    m = t.getMonth();
  if (k === 'week') return accDay(new Date(y, m, t.getDate() + ((7 - t.getDay()) % 7))); // to Sunday
  if (k === 'month') return accDay(new Date(y, m + 1, 0));
  if (k === 'next') return accDay(new Date(y, m + 2, 0)); // the furthest: end of next month
  return accDay(t);
}
ACC.due = ACC.due || { preset: 'today', to: accDueEnd('today'), data: null, key: '', loading: false, err: '' };
function accDueLoad(force) {
  const D = ACC.due,
    key = JSON.stringify([ACC.f.branch, D.to]);
  if (D.loading || (!force && D.key === key && (D.data || D.err))) return;
  D.loading = true;
  D.err = '';
  D.key = key;
  const q = 'to=' + encodeURIComponent(D.to) + (ACC.f.branch ? '&branch=' + encodeURIComponent(ACC.f.branch) : '');
  req('GET', '/accounts/dues?' + q)
    .then((r) => {
      D.data = r;
    })
    .catch((e) => {
      D.err = e.message;
    })
    .then(() => {
      D.loading = false;
      if (S.route.page === 'accounts') render();
    });
}
const accDueSt = (s) => (/^Overdue/.test(s) ? 'crit' : /^Due/.test(s) ? 'warn' : 'info');

// ---- sums --------------------------------------------------------------------------------------------
const accLive = (p) => p.status !== 'Cancelled';
/** { INR: n, AED: n } of a list. */
function accByCur(list, k) {
  const o = {};
  list.forEach((x) => {
    o[x.cur] = r2((o[x.cur] || 0) + (+x[k] || 0));
  });
  return o;
}
const accMoneys = (o) =>
  Object.keys(o).length
    ? Object.keys(o)
        .sort()
        .map((c) => money(o[c], c))
        .join('<br>')
    : money(0, 'INR');
const accNum = (v, cur) => (v ? money(v, cur) : '<span class="faint">—</span>');
const accDocBtns = (base, kinds) =>
  `<span class="row" style="gap:4px;flex-wrap:nowrap">${kinds
    .map(
      (k) =>
        `<a class="btn sm" href="${base}/${k}.pdf" download title="Download the ${k} PDF">${ic('download')} ${k === 'invoice' ? 'Invoice' : 'Receipt'}</a>`,
    )
    .join('')}</span>`;

// ---- tax summary: per branch and month --------------------------------------------------------------
function accTaxRows(d) {
  const g = new Map();
  const row = (branch, name, cur, day) => {
    const k = branch + '|' + cur + '|' + day.slice(0, 7);
    if (!g.has(k))
      g.set(k, {
        branch: name,
        month: day.slice(0, 7),
        cur,
        cTaxable: 0,
        cCgst: 0,
        cSgst: 0,
        cVat: 0,
        iTaxable: 0,
        iCgst: 0,
        iSgst: 0,
      });
    return g.get(k);
  };
  d.payments.filter(accLive).forEach((p) => {
    const r = row(p.branch, p.branchName, p.cur, p.day);
    r.cTaxable = r2(r.cTaxable + p.taxable);
    r.cCgst = r2(r.cCgst + p.cgst);
    r.cSgst = r2(r.cSgst + p.sgst);
    r.cVat = r2(r.cVat + p.vat);
  });
  d.sales.forEach((s) => {
    const r = row(s.branch, s.branchName, s.cur, s.day);
    r.iTaxable = r2(r.iTaxable + s.taxable);
    r.iCgst = r2(r.iCgst + s.cgst);
    r.iSgst = r2(r.iSgst + s.sgst);
  });
  return [...g.values()]
    .map((r) => Object.assign(r, { tax: r2(r.cCgst + r.cSgst + r.cVat + r.iCgst + r.iSgst) }))
    .sort((a, b) => b.month.localeCompare(a.month) || a.branch.localeCompare(b.branch));
}
/** Tax by rate: course fees (by the rate charged) and items (by each line's rate). */
function accRateRows(d) {
  const g = new Map();
  const add = (src, cur, label, taxable, cgst, sgst, vat) => {
    const k = src + '|' + cur + '|' + label;
    const r = g.get(k) || { src, cur, rate: label, taxable: 0, cgst: 0, sgst: 0, vat: 0 };
    r.taxable = r2(r.taxable + taxable);
    r.cgst = r2(r.cgst + cgst);
    r.sgst = r2(r.sgst + sgst);
    r.vat = r2(r.vat + vat);
    g.set(k, r);
  };
  d.payments.filter(accLive).forEach((p) => {
    const label = !p.tax
      ? 'No tax'
      : p.vat
        ? 'VAT ' + p.taxPct + '%'
        : 'GST ' + p.taxPct + '% (CGST ' + p.cgstPct + '% + SGST ' + p.sgstPct + '%)';
    add('Course fees', p.cur, label, p.taxable, p.cgst, p.sgst, p.vat);
  });
  d.sales.forEach((s) =>
    s.rates.forEach((x) =>
      add(
        'Item Sell',
        s.cur,
        'GST ' + r2(x.cgstPct + x.sgstPct) + '% (CGST ' + x.cgstPct + '% + SGST ' + x.sgstPct + '%)',
        x.taxable,
        x.cgst,
        x.sgst,
        0,
      ),
    ),
  );
  return [...g.values()].sort(
    (a, b) => a.src.localeCompare(b.src) || a.cur.localeCompare(b.cur) || a.rate.localeCompare(b.rate),
  );
}

// ---- the page -------------------------------------------------------------------------------------------
PAGES.accounts = function () {
  accLoad(false);
  accDueLoad(false);
  const f = ACC.f,
    d = ACC.data;
  const brs = (d && d.branches) || (S.branches || []).filter((b) => inScope(b.id));
  const presets = [
    ['today', 'Today'],
    ['month', 'This month'],
    ['last', 'Last month'],
    ['fy', 'This financial year'],
  ];
  const bar = `<div class="tb" style="flex-wrap:wrap;gap:8px;margin-bottom:12px"><select data-change="accBranch" aria-label="Branch"><option value="">All branches</option>${brs
    .map((b) => `<option value="${esc(b.id)}"${f.branch === b.id ? ' selected' : ''}>${esc(b.name)}</option>`)
    .join('')}</select>${
    // the payment period does not apply to collections due (that list has its own "due up to")
    ACC.tab === 'due'
      ? ''
      : presets
          .map(
            (p) =>
              `<button class="btn sm${f.preset === p[0] ? ' primary' : ''}" data-act="accPreset" data-k="${p[0]}">${p[1]}</button>`,
          )
          .join('') +
        `<label class="row sm muted">From <input type="date" value="${esc(f.from)}" data-change="accDay" data-k="from" max="${accDay(new Date())}"></label><label class="row sm muted">To <input type="date" value="${esc(f.to)}" data-change="accDay" data-k="to" max="${accDay(new Date())}"></label>`
  }<button class="btn sm" data-act="accReload" title="Load again">${ic('refresh')} Refresh</button></div>`;
  const head = ph(
    'Accounts',
    'Course payments, cancelled transactions, refunds, Item Sell invoices and taxes – read-only, with the invoices and receipts.',
    d ? `<button class="btn" data-act="accExport">${ic('download')} Export to Excel</button>` : '',
  );
  if (ACC.err) return head + bar + card('', emptyBox('Could not load the accounts data', ACC.err));
  if (!d) return head + bar + card('', emptyBox('Loading…', 'Collecting payments, invoices and taxes'));

  const live = d.payments.filter(accLive);
  const taxAll = {};
  [live, d.sales].forEach((list) =>
    list.forEach((x) => {
      taxAll[x.cur] = r2((taxAll[x.cur] || 0) + (+x.cgst || 0) + (+x.sgst || 0) + (+x.vat || 0));
    }),
  );
  // What should come in today: instalments due today plus the overdue ones (whatever period is chosen above)
  const dd = ACC.due.data,
    now = dd ? dd.rows.filter((r) => r.dueNow) : [],
    late = now.filter((r) => r.overdue).length;
  const dueKpi = kpi(
    'To be collected today',
    dd ? accMoneys(accByCur(now, 'toPay')) : ACC.due.err ? '—' : '…',
    dd
      ? now.length - late + ' due today · ' + late + ' overdue – see the list up to next month'
      : ACC.due.err || 'Instalments due',
    'data-act="accTab" data-k="due"',
    late ? 'crit' : now.length ? 'warn' : '',
  );
  const kpis = `<div class="kpis" style="margin-bottom:12px">${dueKpi}${kpi(
    'Course payments',
    accMoneys(accByCur(live, 'amount')),
    live.length + ' receipt' + (live.length === 1 ? '' : 's'),
    'data-act="accTab" data-k="pay"',
  )}${kpi(
    'Cancelled transactions',
    accMoneys(accByCur(d.cancelled, 'amount')),
    d.cancelled.length + ' cancelled · ' + d.refunds.length + ' refund' + (d.refunds.length === 1 ? '' : 's'),
    'data-act="accTab" data-k="can"',
    d.cancelled.length ? 'warn' : '',
  )}${kpi(
    'Item Sell',
    accMoneys(accByCur(d.sales, 'total')),
    d.sales.length + ' invoice' + (d.sales.length === 1 ? '' : 's'),
    'data-act="accTab" data-k="item"',
  )}${kpi('Tax collected', accMoneys(taxAll), 'CGST + SGST + VAT, cancelled left out', 'data-act="accTab" data-k="tax"')}</div>`;
  const tabs = tabsBar(
    [
      ['due', 'Collections due' + (dd ? ' (' + dd.rows.length + ')' : '')],
      ['pay', 'Course payments (' + d.payments.length + ')'],
      ['can', 'Cancelled & refunds (' + (d.cancelled.length + d.refunds.length) + ')'],
      ['item', 'Item Sell (' + d.sales.length + ')'],
      ['tax', 'Taxes'],
    ],
    ACC.tab,
    'accTab',
  );
  let body = '';
  if (ACC.tab === 'due') body = accDueBody();
  else if (ACC.tab === 'pay') body = card('', accPayTable(d.payments), { np: 1 });
  else if (ACC.tab === 'can')
    body =
      card('Cancelled transactions', accCancelTable(d.cancelled), { np: 1 }) +
      card('Refunds', accRefundTable(d.refunds), { np: 1 });
  else if (ACC.tab === 'item') body = card('', accSaleTable(d.sales), { np: 1 });
  else
    body =
      card('Tax by branch and month', accTaxTable(accTaxRows(d)), { np: 1 }) +
      card('Tax by rate', accRateTable(accRateRows(d)), { np: 1 });
  return (
    head +
    bar +
    (ACC.loading ? '<p class="muted xs">Updating…</p>' : '') +
    (d.truncated
      ? '<p class="muted xs">Only the latest 20 000 payments are shown – choose a shorter period.</p>'
      : '') +
    kpis +
    tabs +
    body
  );
};

function accDueBody() {
  const D = ACC.due,
    dd = D.data,
    today = accDueEnd('today'),
    limit = (dd && dd.limit) || accDueEnd('next');
  const presets = [
    ['today', 'Today'],
    ['week', 'This week'],
    ['month', 'This month'],
    ['next', 'Up to end of next month'],
  ];
  const bar = `<div class="tb" style="flex-wrap:wrap;gap:8px;margin-bottom:12px"><span class="sm muted">Instalments due</span>${presets
    .map(
      (p) =>
        `<button class="btn sm${D.preset === p[0] ? ' primary' : ''}" data-act="accDuePreset" data-k="${p[0]}">${p[1]}</button>`,
    )
    .join(
      '',
    )}<label class="row sm muted">Due up to <input type="date" value="${esc(D.to)}" min="${today}" max="${esc(limit)}" data-change="accDueTo"></label>${dd ? `<button class="btn sm" data-act="accDueExport">${ic('download')} Export to Excel</button>` : ''}</div>`;
  if (D.err) return bar + card('', emptyBox('Could not load the instalments due', D.err));
  if (!dd) return bar + card('', emptyBox('Loading…', 'Working out the instalments to be collected'));
  const tbl = accDueTable(dd.rows);
  const shown = tableShown('accDue', dd.rows),
    late = shown.filter((r) => r.overdue);
  const sum =
    `<div class="banner"><span>To be collected up to <b>${esc(fD(dd.to + 'T12:00:00+04:00'))}</b>: <b>${accMoneys(accByCur(shown, 'toPay')).replace(/<br>/g, ' + ')}</b> · ${shown.length} instalment${shown.length === 1 ? '' : 's'}` +
    (late.length
      ? ` · of which overdue: <b>${accMoneys(accByCur(late, 'toPay')).replace(/<br>/g, ' + ')}</b> (${late.length})`
      : '') +
    (D.loading ? ' · updating…' : '') +
    `</span></div>`;
  return bar + sum + card('', tbl, { np: 1 });
}
function accDueTable(rows) {
  const day = (v) => (v ? esc(fD(v + 'T12:00:00+04:00')) : '<span class="faint">—</span>');
  return table(
    'accDue',
    [
      { h: 'S.No', f: (_r, n) => n },
      {
        h: 'Child name',
        f: (r) =>
          `<b>${esc(r.student)}</b>` +
          (r.parent || r.mobile
            ? `<div class="muted xs">${esc(r.parent)}${r.mobile ? ' · ' + esc(r.mobile) : ''}</div>`
            : ''),
        s: (r) => r.student,
      },
      { h: 'Programme', f: (r) => esc(r.programme), s: (r) => r.programme },
      { h: 'Branch', f: (r) => esc(r.branchName), s: (r) => r.branchName },
      { h: 'Amount to be paid', r: 1, f: (r) => `<b>${money(r.toPay, r.cur)}</b>`, s: (r) => r.toPay },
      { h: 'Instalment', f: (r) => esc(r.n + ' of ' + r.of), s: (r) => r.n },
      { h: 'Due date', f: (r) => day(r.due), s: (r) => r.due },
      {
        h: 'Next instalment date',
        f: (r) => (r.next ? day(r.next) : '<span class="faint">Last instalment</span>'),
        s: (r) => r.next || '9',
      },
      { h: 'Total fee', r: 1, f: (r) => money(r.totalFee, r.cur), s: (r) => r.totalFee },
      { h: 'Total paid till date', r: 1, f: (r) => money(r.paid, r.cur), s: (r) => r.paid },
      { h: 'Status', f: (r) => bdg(r.status, accDueSt(r.status)), s: (r) => r.status },
    ],
    rows,
    {
      ps: 25,
      et: 'Nothing to collect',
      ed: 'No instalment is due in this period' + (ACC.f.branch ? ' for this branch' : '') + '.',
    },
  );
}
function accPayTable(rows) {
  return table(
    'accPay',
    [
      { h: 'Date', f: (p) => esc(p.when), s: (p) => p.day + p.when.slice(11) },
      { h: 'Receipt no.', f: (p) => `<span class="mono">${esc(p.receiptNo)}</span>`, s: (p) => p.receiptNo },
      { h: 'Invoice no.', f: (p) => `<span class="mono">${esc(p.invoiceNo)}</span>` },
      { h: 'Branch', f: (p) => esc(p.branchName), s: (p) => p.branchName },
      {
        h: 'Student',
        f: (p) => esc(p.student || p.studentId) + (p.parent ? `<div class="muted xs">${esc(p.parent)}</div>` : ''),
        s: (p) => p.student,
      },
      { h: 'Programme', f: (p) => esc(p.programme) },
      { h: 'Method', f: (p) => esc(p.method) + (p.ref ? `<div class="muted xs mono">${esc(p.ref)}</div>` : '') },
      { h: 'Amount', r: 1, f: (p) => money(p.amount, p.cur), s: (p) => p.amount },
      { h: 'Taxable', r: 1, f: (p) => money(p.taxable, p.cur), s: (p) => p.taxable },
      { h: 'CGST', r: 1, f: (p) => accNum(p.cgst, p.cur) },
      { h: 'SGST', r: 1, f: (p) => accNum(p.sgst, p.cur) },
      { h: 'VAT', r: 1, f: (p) => accNum(p.vat, p.cur) },
      { h: 'Status', f: (p) => bdg(p.status, p.status === 'Cancelled' ? 'crit' : 'ok') },
      { h: '', f: (p) => accDocBtns('/api/v1/payments/' + encodeURIComponent(p.id), ['invoice', 'receipt']) },
    ],
    rows,
    { ps: 25, et: 'No course payments', ed: 'No payments in this period and branch.' },
  );
}
function accCancelTable(rows) {
  return table(
    'accCan',
    [
      { h: 'Paid on', f: (p) => esc(p.when), s: (p) => p.day },
      { h: 'Receipt no.', f: (p) => `<span class="mono">${esc(p.receiptNo)}</span>` },
      { h: 'Branch', f: (p) => esc(p.branchName) },
      { h: 'Student', f: (p) => esc(p.student || p.studentId) },
      { h: 'Programme', f: (p) => esc(p.programme) },
      { h: 'Method', f: (p) => esc(p.method) },
      { h: 'Amount', r: 1, f: (p) => money(p.amount, p.cur), s: (p) => p.amount },
      { h: 'Tax', r: 1, f: (p) => accNum(p.tax, p.cur) },
      { h: 'Cancelled on', f: (p) => esc(p.cancel.at) },
      { h: 'Cancelled by', f: (p) => esc(p.cancel.by) },
      { h: "Parent's knowledge", f: (p) => esc(p.cancel.parentAware) },
      { h: 'Reason', f: (p) => esc(p.cancel.reason) },
      { h: '', f: (p) => accDocBtns('/api/v1/payments/' + encodeURIComponent(p.id), ['invoice', 'receipt']) },
    ],
    rows,
    { ps: 25, et: 'No cancelled transactions', ed: 'No payment was cancelled in this period.' },
  );
}
function accRefundTable(rows) {
  return table(
    'accRef',
    [
      { h: 'Requested on', f: (r) => esc(r.when), s: (r) => r.day },
      { h: 'Refund', f: (r) => `<span class="mono">${esc(r.id)}</span>` },
      { h: 'Branch', f: (r) => esc(r.branchName) },
      { h: 'Student', f: (r) => esc(r.student || r.studentId) },
      { h: 'Programme', f: (r) => esc(r.programme) },
      { h: 'Enrolment', f: (r) => `<span class="mono">${esc(r.enrolment)}</span>` },
      { h: 'Amount', r: 1, f: (r) => money(r.amount, r.cur), s: (r) => r.amount },
      { h: 'Rule', f: (r) => esc(r.rule) },
      { h: 'Reason', f: (r) => esc(r.reason) },
      {
        h: 'Status',
        f: (r) => bdg(r.status, r.status === 'Processed' ? 'ok' : r.status === 'Rejected' ? 'crit' : 'warn'),
      },
      { h: 'Requested by', f: (r) => esc(r.by) },
    ],
    rows,
    { ps: 25, et: 'No refunds', ed: 'No refund was requested in this period.' },
  );
}
function accSaleTable(rows) {
  return table(
    'accSale',
    [
      { h: 'Date', f: (s) => esc(s.when), s: (s) => s.day + s.when.slice(11) },
      { h: 'Invoice no.', f: (s) => `<span class="mono">${esc(s.invoiceNo)}</span>`, s: (s) => s.invoiceNo },
      { h: 'Branch', f: (s) => esc(s.branchName) },
      {
        h: 'Customer',
        f: (s) =>
          esc(s.customer) +
          `<div class="muted xs">${esc(s.customerType)}${s.studentId ? ' · ' + esc(s.studentId) : ''}</div>`,
      },
      { h: 'Items', f: (s) => esc(s.items) },
      { h: 'Method', f: (s) => esc(s.method) + (s.ref ? `<div class="muted xs mono">${esc(s.ref)}</div>` : '') },
      { h: 'Taxable', r: 1, f: (s) => money(s.taxable, s.cur), s: (s) => s.taxable },
      { h: 'CGST', r: 1, f: (s) => accNum(s.cgst, s.cur) },
      { h: 'SGST', r: 1, f: (s) => accNum(s.sgst, s.cur) },
      { h: 'Total', r: 1, f: (s) => money(s.total, s.cur), s: (s) => s.total },
      { h: 'Sold by', f: (s) => esc(s.by) },
      { h: '', f: (s) => accDocBtns('/api/v1/sell/sales/' + encodeURIComponent(s.id), ['invoice', 'receipt']) },
    ],
    rows,
    { ps: 25, et: 'No Item Sell invoices', ed: 'No items were sold in this period and branch.' },
  );
}
function accTaxTable(rows) {
  return table(
    'accTax',
    [
      { h: 'Month', f: (r) => esc(r.month), s: (r) => r.month },
      { h: 'Branch', f: (r) => esc(r.branch) },
      { h: 'Course fees – taxable', r: 1, f: (r) => accNum(r.cTaxable, r.cur) },
      { h: 'Course CGST', r: 1, f: (r) => accNum(r.cCgst, r.cur) },
      { h: 'Course SGST', r: 1, f: (r) => accNum(r.cSgst, r.cur) },
      { h: 'Course VAT', r: 1, f: (r) => accNum(r.cVat, r.cur) },
      { h: 'Item Sell – taxable', r: 1, f: (r) => accNum(r.iTaxable, r.cur) },
      { h: 'Item CGST', r: 1, f: (r) => accNum(r.iCgst, r.cur) },
      { h: 'Item SGST', r: 1, f: (r) => accNum(r.iSgst, r.cur) },
      { h: 'Total tax', r: 1, f: (r) => `<b>${money(r.tax, r.cur)}</b>`, s: (r) => r.tax },
    ],
    rows,
    { ps: 50, flt: 0, et: 'No tax in this period' },
  );
}
function accRateTable(rows) {
  return table(
    'accRate',
    [
      { h: 'Source', f: (r) => esc(r.src) },
      { h: 'Rate', f: (r) => esc(r.rate) },
      { h: 'Taxable', r: 1, f: (r) => money(r.taxable, r.cur) },
      { h: 'CGST', r: 1, f: (r) => accNum(r.cgst, r.cur) },
      { h: 'SGST', r: 1, f: (r) => accNum(r.sgst, r.cur) },
      { h: 'VAT', r: 1, f: (r) => accNum(r.vat, r.cur) },
      { h: 'Total tax', r: 1, f: (r) => `<b>${money(r2(r.cgst + r.sgst + r.vat), r.cur)}</b>` },
    ],
    rows,
    { ps: 50, flt: 0, et: 'No tax in this period' },
  );
}

// ---- actions ------------------------------------------------------------------------------------------
Object.assign(ACT, {
  accTab(d) {
    ACC.tab = d.k;
    render();
  },
  accPreset(d) {
    const r = accRange(d.k);
    Object.assign(ACC.f, { from: r[0], to: r[1], preset: d.k });
    render();
  },
  accReload() {
    accLoad(true);
    accDueLoad(true);
    render();
  },
  accDuePreset(d) {
    Object.assign(ACC.due, { preset: d.k, to: accDueEnd(d.k) });
    render();
  },
  accDueExport() {
    const dd = ACC.due.data;
    if (!dd) return;
    const rows = tableShown('accDue', dd.rows); // what the list shows, with its filters
    const cols = [
      ['S.No', (_r, i) => i + 1, 6],
      ['Child name', (r) => r.student, 24],
      ['Student ID', (r) => r.studentId, 14],
      ['Parent', (r) => r.parent, 22],
      ['Mobile', (r) => r.mobile, 16],
      ['Programme', (r) => r.programme, 24],
      ['Branch', (r) => r.branchName, 16],
      ['Enrolment', (r) => r.enrolment, 14],
      ['Currency', (r) => r.cur, 9],
      ['Amount to be paid', (r) => r.toPay, 16],
      ['Instalment', (r) => r.n + ' of ' + r.of, 11],
      ['Instalment amount', (r) => r.amount, 16],
      ['Due date', (r) => r.due, 12],
      ['Next instalment date', (r) => r.next || 'Last instalment', 18],
      ['Total fee', (r) => r.totalFee, 12],
      ['Total paid till date', (r) => r.paid, 16],
      ['Status', (r) => r.status, 20],
    ];
    const bname = ACC.f.branch
      ? ((S.branches || []).find((b) => b.id === ACC.f.branch) || { name: ACC.f.branch }).name
      : 'All branches';
    saveBlob(
      xlsxBook([
        {
          name: 'Collections due',
          rows: [cols.map((c) => c[0])].concat(rows.map((r, i) => cols.map((c) => c[1](r, i)))),
          widths: cols.map((c) => c[2]),
        },
        {
          name: 'About',
          rows: [
            ['Lab of Future – instalments to be collected'],
            ['Branch: ' + bname],
            ['Due up to ' + dd.to + ' (overdue instalments included), as of ' + dd.today],
            ['Amount to be paid = what is still open on that instalment (part payments already taken off).'],
            ['Sandbox / test enrolments are never included.'],
          ],
          widths: [100],
        },
      ]),
      'collections-due-to-' + dd.to + (ACC.f.branch ? '-' + ACC.f.branch : '') + '.xlsx',
    );
    toast('Collections due exported to Excel', 'ok');
  },
  accExport() {
    if (!ACC.data) return;
    const d = ACC.data,
      n = (v) => (typeof v === 'number' ? v : v == null ? '' : String(v));
    const sheet = (name, cols, rows) => ({
      name,
      rows: [cols.map((c) => c[0])].concat(rows.map((r) => cols.map((c) => n(c[1](r))))),
      widths: cols.map((c) => c[2] || 14),
    });
    const pay = [
      ['Date', (p) => p.when, 17],
      ['Receipt no.', (p) => p.receiptNo, 20],
      ['Invoice no.', (p) => p.invoiceNo, 18],
      ['Branch', (p) => p.branchName, 16],
      ['Branch GSTIN', (p) => p.gstin, 18],
      ['Student ID', (p) => p.studentId],
      ['Student', (p) => p.student, 22],
      ['Parent', (p) => p.parent, 22],
      ['Enrolment', (p) => p.enrolment],
      ['Programme', (p) => p.programme, 22],
      ['Method', (p) => p.method],
      ['Reference', (p) => p.ref, 18],
      ['Currency', (p) => p.cur, 9],
      ['Amount', (p) => p.amount],
      ['Taxable value', (p) => p.taxable],
      ['Tax %', (p) => p.taxPct, 8],
      ['CGST', (p) => p.cgst],
      ['SGST', (p) => p.sgst],
      ['VAT', (p) => p.vat],
      ['Status', (p) => p.status, 11],
      ['Recorded by', (p) => p.by, 18],
    ];
    const can = pay.slice(0, 14).concat([
      ['Tax', (p) => p.tax],
      ['Cancelled on', (p) => p.cancel.at, 17],
      ['Cancelled by', (p) => p.cancel.by, 18],
      ["Parent's knowledge", (p) => p.cancel.parentAware, 10],
      ['Reason', (p) => p.cancel.reason, 50],
    ]);
    const ref = [
      ['Requested on', (r) => r.when, 17],
      ['Refund', (r) => r.id],
      ['Branch', (r) => r.branchName, 16],
      ['Student ID', (r) => r.studentId],
      ['Student', (r) => r.student, 22],
      ['Enrolment', (r) => r.enrolment],
      ['Programme', (r) => r.programme, 22],
      ['Currency', (r) => r.cur, 9],
      ['Amount', (r) => r.amount],
      ['Suggested', (r) => r.suggested],
      ['Rule', (r) => r.rule, 24],
      ['Reason', (r) => r.reason, 40],
      ['Status', (r) => r.status, 11],
      ['Requested by', (r) => r.by, 18],
    ];
    const sale = [
      ['Date', (s) => s.when, 17],
      ['Invoice no.', (s) => s.invoiceNo, 18],
      ['Receipt no.', (s) => s.receiptNo, 20],
      ['Branch', (s) => s.branchName, 16],
      ['Branch GSTIN', (s) => s.gstin, 18],
      ['Customer', (s) => s.customer, 22],
      ['Customer type', (s) => s.customerType],
      ['Student ID', (s) => s.studentId],
      ['Items', (s) => s.items, 40],
      ['Method', (s) => s.method],
      ['Reference', (s) => s.ref, 18],
      ['Currency', (s) => s.cur, 9],
      ['Taxable value', (s) => s.taxable],
      ['CGST', (s) => s.cgst],
      ['SGST', (s) => s.sgst],
      ['Total', (s) => s.total],
      ['Sold by', (s) => s.by, 18],
    ];
    const tax = [
      ['Month', (r) => r.month, 9],
      ['Branch', (r) => r.branch, 16],
      ['Currency', (r) => r.cur, 9],
      ['Course fees – taxable', (r) => r.cTaxable, 18],
      ['Course CGST', (r) => r.cCgst],
      ['Course SGST', (r) => r.cSgst],
      ['Course VAT', (r) => r.cVat],
      ['Item Sell – taxable', (r) => r.iTaxable, 18],
      ['Item CGST', (r) => r.iCgst],
      ['Item SGST', (r) => r.iSgst],
      ['Total tax', (r) => r.tax],
    ];
    const rate = [
      ['Source', (r) => r.src, 14],
      ['Currency', (r) => r.cur, 9],
      ['Rate', (r) => r.rate, 36],
      ['Taxable value', (r) => r.taxable],
      ['CGST', (r) => r.cgst],
      ['SGST', (r) => r.sgst],
      ['VAT', (r) => r.vat],
      ['Total tax', (r) => r2(r.cgst + r.sgst + r.vat)],
    ];
    const f = ACC.f,
      bname = f.branch ? (d.branches.find((b) => b.id === f.branch) || { name: f.branch }).name : 'All branches';
    saveBlob(
      xlsxBook([
        sheet('Course payments', pay, d.payments),
        sheet('Cancelled', can, d.cancelled),
        sheet('Refunds', ref, d.refunds),
        sheet('Item Sell', sale, d.sales),
        sheet('Tax by month', tax, accTaxRows(d)),
        sheet('Tax by rate', rate, accRateRows(d)),
        {
          name: 'About',
          rows: [
            ['Lab of Future – accounts export'],
            ['Branch: ' + bname],
            ['Period: ' + f.from + ' to ' + f.to + ' (branch time)'],
            ['Course payments include the tax: taxable value + CGST + SGST (India) or VAT (UAE) = amount.'],
            ['Cancelled payments are listed, but left out of the tax sheets.'],
            ['Sandbox / test transactions are never included.'],
          ],
          widths: [110],
        },
      ]),
      'accounts-' + f.from + '-to-' + f.to + (f.branch ? '-' + f.branch : '') + '.xlsx',
    );
    toast('Accounts exported to Excel', 'ok');
  },
});
Object.assign(CHG, {
  accDueTo(el) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(el.value)) return;
    const lim = (ACC.due.data && ACC.due.data.limit) || accDueEnd('next'),
      today = accDueEnd('today');
    ACC.due.to = el.value < today ? today : el.value > lim ? lim : el.value;
    ACC.due.preset = '';
    render();
  },
  accBranch(el) {
    ACC.f.branch = el.value;
    render();
  },
  accDay(el) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(el.value)) return;
    ACC.f[el.dataset.k] = el.value;
    ACC.f.preset = '';
    if (ACC.f.from > ACC.f.to) ACC.f[el.dataset.k === 'from' ? 'to' : 'from'] = el.value;
    render();
  },
});
