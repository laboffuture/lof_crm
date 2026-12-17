// ---------------- Payments → Payment links / Cancelled
// Every payment link: who it went to, who created and sent it (how, when) and whether the parent paid.
// Counsellors see only the links they shared (the server filters). Cancelled transactions have their own section.
function canSeeLinks() {
  return can('payments', 'V') || can('payments', 'C') || can('enrollments', 'C') || can('opportunities', 'E');
}
window.canSeeLinks = canSeeLinks;
(function () {
  var g = GROUPS.find(function (x) {
    return x.id === 'pay';
  });
  if (!g) return;
  var at =
    g.tabs.findIndex(function (t) {
      return t[0] === 'payRecords';
    }) + 1;
  g.tabs.splice(
    at,
    0,
    ['payCancelled', 'Cancelled', 'x', 'payments'],
    ['payLinks', 'Payment links', 'link', '*plinks'],
  );
})();
const PL_PAGE_SIZE = 15;
function paymentLinkList() {
  return (S.paymentLinkList ||= { page: 1, sort: 'created', direction: 'desc', request: 0 });
}
function invalidatePaymentLinks() {
  const list = S.paymentLinkList;
  if (!list) return;
  clearTimeout(list.timer);
  list.request++;
  list.at = 0;
  list.loading = false;
  if (S.route.page === 'payLinks') loadPL();
}
function loadPL() {
  const owner = S;
  if (!owner) return;
  const list = paymentLinkList();
  clearTimeout(list.timer);
  const request = ++list.request;
  const params = new URLSearchParams({
    limit: PL_PAGE_SIZE,
    offset: (list.page - 1) * PL_PAGE_SIZE,
    status: S.plF || '',
    q: S.plQ || '',
    from: S.plFrom || '',
    to: S.plTo || '',
    sort: list.sort,
    direction: list.direction,
  });
  list.loading = true;
  list.error = '';
  req('GET', '/payments/link-list?' + params)
    .then((r) => {
      if (request !== list.request || S !== owner) return;
      const lastPage = Math.max(1, Math.ceil(r.total / PL_PAGE_SIZE));
      if (list.page > lastPage) {
        list.page = lastPage;
        loadPL();
        return;
      }
      list.data = r;
    })
    .catch((e) => {
      if (request === list.request && e.message !== 'Signed out') list.error = e.message;
    })
    .finally(() => {
      if (request !== list.request) return;
      list.at = Date.now();
      list.loading = false;
      if (S === owner && S.route.page === 'payLinks') {
        if (!S.modal && document.activeElement?.id === 'plQ') render();
        else safeRender();
      }
    });
}
function changePL(page, delay = 0) {
  const owner = S;
  const list = paymentLinkList();
  list.page = page;
  list.data = null;
  list.error = '';
  if (delay) {
    clearTimeout(list.timer);
    list.request++;
    list.loading = true;
    list.timer = setTimeout(() => {
      if (S === owner) loadPL();
    }, delay);
  } else {
    loadPL();
    render();
  }
}
var PL_KIND = {
  opp: 'Opportunity – enrols on payment',
  'walk-in': 'Walk-in – enrols on payment',
  collect: 'Payment collection',
  reminder: 'Instalment reminder',
};
function plStatus(x) {
  if (x.status === 'paid')
    return x.applyError
      ? ['Paid – enrol by hand', 'crit']
      : x.paymentStatus === 'Cancelled'
        ? ['Paid – payment cancelled later', 'warn']
        : ['Paid', 'ok'];
  return (
    {
      created: ['Awaiting payment', 'warn'],
      expired: ['Not paid – expired', 'crit'],
      replaced: ['Not paid – replaced', ''],
      cancelled: ['Not paid – cancelled', ''],
      failed: ['Payment failed', 'crit'],
    }[x.status] || [x.status, '']
  );
}
CHG.plDay = function (el) {
  if (el.value && el.value < '2000') return; // the year is still being typed
  S[el.name] = el.value;
  changePL(1);
};
CHG.plF = function (el) {
  S.plF = el.value;
  changePL(1);
};
INP.plQ = function (el) {
  S.plQ = el.value;
  changePL(1, 250);
};
ACT.plRefresh = function () {
  loadPL();
  render();
};
ACT.plOpen = function (d) {
  const links = S.route.page === 'opp' ? S.oppLinks?.[S.route.id] : S.paymentLinkList?.data?.items;
  const link = links?.find((item) => item.id === d.id);
  if (link?.status === 'created') openModal('plink', { link });
};
ACT.plPage = function (d) {
  changePL(Number(d.p));
};
ACT.plSort = function (d) {
  const list = paymentLinkList();
  list.direction = list.sort === d.key && list.direction === 'asc' ? 'desc' : 'asc';
  list.sort = d.key;
  changePL(1);
};
function plSortHeader(list, key, label) {
  const arrow = list.sort === key ? (list.direction === 'asc' ? ' ▲' : ' ▼') : '';
  return `<button class="btn sm" data-act="plSort" data-key="${key}">${label}${arrow}</button>`;
}
function plSendHistory(x) {
  const history = x.sendHistory || [];
  if (!history.length) return '<span class="muted xs">No send recorded in the CRM</span>';
  const event = (send) => `
    <div>${esc(send.via || '—')} · ${fD(send.at)}, ${fT(send.at)}${send.status ? ' · ' + esc(send.status) : ''}</div>
    <div class="muted xs">By ${esc(send.by || '—')}${send.recipient ? ' · To ' + esc(send.recipient) : ''}${send.to ? ' · ' + esc(send.to) : ''}</div>`;
  return (
    event(history[0]) +
    (x.sends > 1
      ? `
    <details class="xs">
      <summary>Send history (${x.sends})</summary>
      <ul>${history.map((send) => '<li>' + event(send) + '</li>').join('')}</ul>
      ${history.length < x.sends ? '<div class="muted">Earlier sends were counted before recipient history was recorded.</div>' : ''}
    </details>`
      : '')
  );
}

PAGES.payLinks = function () {
  if (!canSeeLinks()) return ph('Payment links', '') + emptyBox('No access', 'Your role cannot see payment links.');
  const PL = paymentLinkList();
  if (!PL.loading && (!PL.at || Date.now() - PL.at > 60_000)) loadPL();
  const data = PL.data;
  const f = S.plF || '';
  const sum = data?.totals.collected.reduce((total, x) => total + toAED(x.amount, x.currency), 0) || 0;
  var cols = [
    {
      h: plSortHeader(PL, 'created', 'Created'),
      f: function (x) {
        return (
          fD(x.createdAt) +
          ', ' +
          fT(x.createdAt) +
          '<div class="muted xs">by ' +
          esc(x.createdBy || '—') +
          '</div><div class="mono xs">' +
          esc(x.id) +
          '</div>' +
          (x.sandbox ? bdg('Sandbox', 'info') : '')
        );
      },
    },
    {
      h: 'To (parent)',
      f: function (x) {
        return (
          '<b>' +
          esc(x.parent || '—') +
          '</b><div class="muted xs">' +
          esc([x.phone, x.email].filter(Boolean).join(' · ')) +
          '</div>'
        );
      },
    },
    {
      h: 'Student / for',
      f: function (x) {
        return (
          (x.studentId ? '<a ' + sgo(x.studentId) + '>' + esc(x.student) + '</a>' : esc(x.student || '—')) +
          '<div class="muted xs">' +
          esc(x.prog) +
          ' · ' +
          esc(branchName(x.branch)) +
          '</div><div class="muted xs">' +
          esc(PL_KIND[x.kind] || x.kind) +
          ' · <span class="mono">' +
          esc(x.kind === 'opp' ? x.opp || '' : x.enrollment || x.opp || '') +
          '</span></div>'
        );
      },
    },
    {
      h: plSortHeader(PL, 'amount', 'Amount'),
      r: 1,
      f: function (x) {
        return money(x.amount, x.currency);
      },
    },
    {
      h: 'Last send',
      f: plSendHistory,
    },
    {
      h: 'Paid?',
      f: function (x) {
        var st = plStatus(x);
        var more =
          x.status === 'paid'
            ? (x.paidAt ? fDT(x.paidAt) : '') + (x.receipt ? ' · <span class="mono">' + esc(x.receipt) + '</span>' : '')
            : x.status === 'created'
              ? x.expiresAt
                ? 'Valid until ' + fDT(x.expiresAt)
                : 'Open until the next reminder'
              : '';
        return (
          bdg(st[0], st[1]) +
          (more ? '<div class="muted xs">' + more + '</div>' : '') +
          (x.applyError ? '<div class="muted xs">' + esc(x.applyError) + '</div>' : '')
        );
      },
    },
    {
      h: '',
      f: function (x) {
        return x.status === 'created'
          ? '<button class="btn sm" data-act="plOpen" data-id="' +
              esc(x.id) +
              '">Open link</button>'
          : '';
      },
    },
  ];
  var tools =
    '<input id="plQ" data-input="plQ" value="' +
    esc(S.plQ || '') +
    '" placeholder="Search parent, contact, student or link…" maxlength="200" aria-label="Search payment links" style="min-width:240px">' +
    '<select data-change="plF" aria-label="Status"><option value="">All links</option><option value="open"' +
    (f === 'open' ? ' selected' : '') +
    '>Awaiting payment</option><option value="paid"' +
    (f === 'paid' ? ' selected' : '') +
    '>Paid</option><option value="unpaid"' +
    (f === 'unpaid' ? ' selected' : '') +
    '>Not paid (expired / replaced)</option></select>' +
    [
      ['plFrom', 'Created from'],
      ['plTo', 'to'],
    ]
      .map(function (d) {
        return (
          '<label class="row sm muted">' +
          d[1] +
          ' <input type="date" class="fi" id="' +
          d[0] +
          '" name="' +
          d[0] +
          '" value="' +
          (S[d[0]] || '') +
          '" data-change="plDay"></label>'
        );
      })
      .join('') +
    '<button class="btn" data-act="plRefresh">' +
    ic('refresh') +
    ' Refresh</button>';
  const summary = data
    ? `
    <div class="sum">
      <div class="it"><small>Links</small><b>${data.totals.links}</b></div>
      <div class="it"><small>Paid</small><b>${data.totals.paid}</b></div>
      <div class="it"><small>Collected through links (AED equivalent)</small><b>${Math.round(sum).toLocaleString('en-US')}</b></div>
      <div class="it"><small>Awaiting payment</small><b>${data.totals.open}</b></div>
      <div class="it"><small>Not paid</small><b>${data.totals.unpaid}</b></div>
    </div>`
    : '';
  const pages = Math.max(1, Math.ceil((data?.total || 0) / PL_PAGE_SIZE));
  const pager = data?.total
    ? `
    <div class="pager" aria-label="Payment link history pagination">
      <span>${data.offset + 1}–${data.offset + data.items.length} of ${data.total}</span>
      <span class="row">
        <button class="btn sm" data-act="plPage" data-p="${PL.page - 1}"${PL.page <= 1 || PL.loading ? ' disabled' : ''}>Previous</button>
        <span>Page ${PL.page} / ${pages}</span>
        <button class="btn sm" data-act="plPage" data-p="${PL.page + 1}"${PL.page >= pages || PL.loading ? ' disabled' : ''}>Next</button>
      </span>
    </div>`
    : '';
  const results = data
    ? table('plinks', cols, data.items, {
        all: true,
        flt: 0, // filtered on the server
        hidePager: true,
        et: data.totals.links ? 'No links match' : 'No payment links yet',
        ed: data.totals.links
          ? 'Change the search, status or dates.'
          : 'Generated payment links appear here, including links that are still waiting to be sent.',
      }) + pager
    : PL.loading
      ? '<p class="muted" role="status" style="padding:16px">Loading payment links…</p>'
      : '';
  return (
    ph('Payment links', data?.own ? 'History of the links you created or sent.' : '', tools) +
    summary +
    (PL.error ? '<div class="banner warn" role="alert">' + esc(PL.error) + '</div>' : '') +
    card('', results, { np: 1 })
  );
};

// Cancelled transactions: their own section; Payment Records lists only active payments
ACT.payCancelCsv = function () {
  var ps = tableShown(
    'pcan',
    S.pay.filter(function (p) {
      return p.status === 'Cancelled' && inScope(p.branch);
    }),
  );
  openModal('csv', {
    name: 'cancelled-transactions',
    head: [
      'Payment',
      'Receipt',
      'Paid on',
      'Student',
      'Branch',
      'Enrolment',
      'Amount',
      'Currency',
      'Method',
      'Reference',
      'Cancelled on',
      'Cancelled by',
      "Parent's knowledge",
      'Reason',
    ],
    rows: ps.map(function (p) {
      var s = stuById(p.stu),
        c = p.cancel || {};
      return [
        p.id,
        p.rc,
        fDT(p.at),
        s ? s.first + ' ' + s.last : p.stu,
        branchName(p.branch),
        p.enr,
        p.amt,
        p.cur,
        p.method,
        p.ref,
        c.at ? fDT(c.at) : '',
        c.by || '',
        c.parentAware || '',
        c.reason || '',
      ];
    }),
  });
};
PAGES.payCancelled = function () {
  if (!can('payments', 'V'))
    return ph('Cancelled transactions', '') + emptyBox('No access', 'Your role cannot see payments.');
  var when = function (p) {
    return (p.cancel && p.cancel.at) || p.at;
  };
  var ps = S.pay
    .filter(function (p) {
      return p.status === 'Cancelled' && inScope(p.branch);
    })
    .sort(function (a, b) {
      return new Date(when(b)) - new Date(when(a));
    });
  var seen = tableShown('pcan', ps); // the totals follow the filters of the list
  var tot = seen.reduce(function (a, p) {
    return a + toAED(p.amt, p.cur);
  }, 0);
  var cols = [
    {
      h: 'Cancelled',
      s: when,
      f: function (p) {
        return fDT(when(p)) + '<div class="muted xs">by ' + esc((p.cancel || {}).by || '—') + '</div>';
      },
    },
    {
      h: 'Receipt',
      f: function (p) {
        return (
          '<a data-act="receipt" data-id="' +
          esc(p.id) +
          '" class="mono">' +
          esc(p.rc) +
          '</a><div class="mono muted xs">' +
          esc(p.id) +
          '</div>'
        );
      },
    },
    {
      h: 'Student',
      f: function (p) {
        var s = stuById(p.stu);
        return s ? '<a ' + sgo(s.id) + '>' + esc(s.first + ' ' + s.last) + '</a>' : esc(p.stu);
      },
    },
    {
      h: 'Branch / enrolment',
      f: function (p) {
        return esc(branchName(p.branch)) + '<div class="mono muted xs">' + esc(p.enr) + '</div>';
      },
    },
    {
      h: 'Amount',
      r: 1,
      s: function (p) {
        return toAED(p.amt, p.cur);
      },
      f: function (p) {
        return money(p.amt, p.cur);
      },
    },
    {
      h: 'Originally paid',
      f: function (p) {
        return (
          fDT(p.at) +
          '<div class="muted xs">' +
          esc(p.method) +
          (p.ref && p.ref !== '—' ? ' · ' + esc(p.ref) : '') +
          '</div>'
        );
      },
    },
    {
      h: "Parent's knowledge",
      f: function (p) {
        var a = (p.cancel || {}).parentAware;
        return a ? bdg(a, a === 'Yes' ? 'ok' : 'warn') : '—';
      },
    },
    {
      h: 'Reason',
      f: function (p) {
        return '<div style="min-width:200px">' + esc((p.cancel || {}).reason || '') + '</div>';
      },
    },
  ];
  return (
    ph(
      'Cancelled transactions',
      'Payments cancelled instead of deleted – receipt numbers are kept, the amounts are left out of every total',
      '<button class="btn" data-act="payCancelCsv">' + ic('download') + ' Export CSV</button>',
    ) +
    '<div class="sum"><div class="it"><small>Cancelled transactions</small><b>' +
    seen.length +
    '</b></div><div class="it"><small>Amount cancelled (AED equivalent)</small><b>' +
    Math.round(tot).toLocaleString('en-US') +
    '</b></div><div class="it muted xs">Not counted in Total collected, reports, dashboards or the enrolment balance</div></div>' +
    card(
      '',
      table('pcan', cols, ps, {
        ps: 15,
        fx: [
          {
            h: 'Branch',
            f: function (p) {
              return esc(branchName(p.branch));
            },
          },
        ],
        et: 'No cancelled transactions',
        ed: 'Use Cancel payment on Payments → Records when a payment was taken by mistake.',
      }),
      { np: 1 },
    )
  );
};
var _payRecCan = PAGES.payRecords;
PAGES.payRecords = function (rt) {
  var h = _payRecCan(rt);
  var n = S.pay.filter(function (p) {
    return p.status === 'Cancelled' && inScope(p.branch);
  }).length;
  return n
    ? h.replace(
        '<div class="it muted xs">INR converted at',
        '<div class="it"><small>Cancelled</small><b><a data-act="go" data-page="payCancelled" tabindex="0">' +
          n +
          '</a></b></div><div class="it muted xs">INR converted at',
      )
    : h;
};
