// ---------------- Payment link from an opportunity (Opportunity 30% / Admission Decision 70%)
// The counsellor fills in the enrolment form (student, programme, fee, payment term) and, instead of enrolling,
// creates a payment link. The server checks the form now and enrols the student automatically when the parent pays.
var LINK_ST = {
  created: ['Awaiting payment', 'warn'],
  paid: ['Paid – enrolled', 'ok'],
  replaced: ['Replaced by a newer link', ''],
  expired: ['Expired', ''],
  cancelled: ['Cancelled', ''],
  failed: ['Failed', 'crit'],
};
function linkWhen(t) {
  return String(t || '')
    .replace('T', ' ')
    .slice(0, 16);
}
function oppLinksCard(o) {
  S.oppLinks = S.oppLinks || {};
  var L = S.oppLinks[o.id];
  if (L === undefined) {
    const owner = S;
    owner.oppLinks[o.id] = null;
    req('GET', '/opps/' + encodeURIComponent(o.id) + '/payment-links')
      .then((r) => {
        owner.oppLinks[o.id] = r.items || [];
      })
      .catch(() => {
        owner.oppLinks[o.id] = [];
      })
      .finally(() => {
        if (S === owner) safeRender();
      });
    return '';
  }
  if (!L || !L.length) return '';
  var rows = L.map(function (l) {
    var st =
      l.status === 'paid' && l.apply_error ? ['Paid – enrol by hand', 'crit'] : LINK_ST[l.status] || [l.status, ''];
    var act =
      l.status === 'created' && canShareLink()
        ? '<button class="btn sm" data-act="plOpen" data-id="' +
          esc(l.id) +
          '" data-opp="' +
          esc(o.id) +
          '">Open link</button>'
        : l.status === 'paid' && !l.apply_error
          ? '<span class="mono xs">' + esc(l.enrollment_id) + '</span>'
          : '';
    if (l.status === 'created' && l.expires_at)
      st = [
        st[0] +
          ' · until ' +
          new Date(l.expires_at).toLocaleString([], {
            day: '2-digit',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
          }),
        st[1],
      ];
    return { l: l, st: st, act: act };
  });
  var cols = [
    {
      h: 'Link',
      f: function (r) {
        // Opens Payments → Payment links, filtered to this link
        return (
          '<a class="mono" tabindex="0" data-act="oppPlOpen" data-id="' +
          esc(r.l.id) +
          '" title="Open in Payment links">' +
          esc(r.l.id) +
          '</a>'
        );
      },
    },
    {
      h: 'Amount',
      r: 1,
      f: function (r) {
        return money(r.l.amount, r.l.currency);
      },
    },
    {
      h: 'Status',
      f: function (r) {
        return (
          bdg(r.st[0], r.st[1]) + (r.l.apply_error ? '<div class="muted xs">' + esc(r.l.apply_error) + '</div>' : '')
        );
      },
    },
    {
      h: 'Shared',
      f: function (r) {
        return esc(r.l.created_by || '') + '<div class="muted xs">' + esc(linkWhen(r.l.created_at)) + '</div>';
      },
    },
    {
      h: '',
      f: function (r) {
        return r.act;
      },
    },
  ];
  return (
    '<div style="height:14px"></div>' +
    card(
      'Payment links',
      table('oppLinks', cols, rows, { all: 1 }) +
        '<p class="muted xs" style="padding:0 14px 12px">When the parent pays, the student is enrolled with the details filled in when the link was shared, and the receipt follows automatically.</p>',
      { np: 1 },
    )
  );
}
// Opportunity → Payment links table: the link ID opens Payments → Payment links, searched to that link
ACT.oppPlOpen = function (d) {
  S.plF = '';
  S.plQ = d.id;
  changePL(1);
  go('payLinks');
};
var _oppPage = PAGES.opp;
PAGES.opp = function (rt) {
  var h = _oppPage(rt);
  var o = typeof oppById === 'function' ? oppById(rt.id) : null;
  if (!o || !inScope(o.branch)) return h;
  if (S.oppLinkOn && !['Enrolled', 'Lost'].includes(o.stage) && canShareLink()) {
    var btn =
      '<button class="btn primary" data-act="oppPayLink" data-id="' +
      esc(o.id) +
      '">' +
      ic('link') +
      ' Send payment link</button>';
    h = h.replace('<div class="row" style="margin-bottom:14px">', '<div class="row" style="margin-bottom:14px">' + btn);
    h = h.replace('<button class="btn primary" data-act="enrollOpp"', '<button class="btn" data-act="enrollOpp"');
  }
  return h + oppLinksCard(o);
};
ACT.oppPayLink = function (d) {
  if (!S.oppLinkOn) return;
  ACT.enrollOpp({ ...d, viaLink: true });
};
// The server lists eligible UAT branches only for configured sandbox environments.
function wizCanTestCheckout(w, fee = w?.calc?.f) {
  return S.paymentSandbox && !w?.opp && fee?.cur === 'INR' &&
    S.uatCheckoutBranches?.includes(fee.branch) && can('enrollments', 'C') && can('payments', 'C');
}
// Why the wizard cannot take an online payment link here ('' = it can)
function wizOnlineBlocked(w, fee = w?.calc?.f) {
  if (w?.opp) {
    if (!S.oppLinkOn) return 'Online payment links need live Easebuzz';
    return canShareLink() ? '' : 'Your role cannot share payment links';
  }
  if (wizCanTestCheckout(w, fee)) return '';
  if (S.paymentSandbox && S.uatCheckoutBranches?.length)
    return 'Choose an eligible INR branch to use sandbox checkout for a walk-in enrolment.';
  if (S.paymentSandbox) return 'Online payment links need live Easebuzz';
  if (!can('enrollments', 'C') || !can('payments', 'C')) return 'Your role needs enrolment and payment access';
  if (fee?.cur !== 'INR') return 'Easebuzz online payments are available for INR fees';
  return '';
}
// Step 2 "Payment via": Offline = counter payment in step 3; Online = payment link in step 3
CHG.wizVia = function (el) {
  if (!S.wiz || S.wiz.creditConflict) return;
  var online = el.value === 'online';
  if (online && wizOnlineBlocked(S.wiz)) return render();
  S.wiz.viaLink = online;
  render();
};
// Enrolment wizard, counter payment step → switch to payment-link mode in place
ACT.wizToLink = function () {
  if (!S.wiz || wizOnlineBlocked(S.wiz, S.wiz.fee)) return;
  S.wiz.viaLink = true;
  render();
};
var _wizMode = ACT.wizMode;
ACT.wizMode = function (d) {
  var via = S.wiz && S.wiz.viaLink;
  _wizMode(d);
  if (via && S.wiz) {
    S.wiz.viaLink = true;
    render();
  }
};
var _wizCancel = ACT.wizCancel;
ACT.wizCancel = function () {
  var w = S.wiz;
  if (w?.linkSaving) return;
  if (w && w.viaLink && w.opp) {
    S.wiz = null;
    S.wizQ = '';
    go('opp', { id: w.opp });
    return;
  }
  _wizCancel();
};
var _wizPage = PAGES.wizard;
PAGES.wizard = function (rt) {
  var h = _wizPage(rt),
    w = S.wiz;
  if (w && w.step === 2) {
    // Step 2: "Payment via" – Offline (counter payment in step 3) or Online (payment link in step 3)
    var why = wizOnlineBlocked(w);
    if (why) w.viaLink = false;
    var radio = function (v, label, sub, on, off) {
      return (
        '<label style="display:flex;gap:10px;align-items:flex-start;padding:10px 12px;border:1px solid var(--line);border-radius:8px;cursor:' +
        (off ? 'not-allowed;opacity:.6' : 'pointer') +
        ';flex:1;min-width:220px"><input type="radio" name="payVia" value="' +
        v +
        '" data-change="wizVia"' +
        (on ? ' checked' : '') +
        (off ? ' disabled' : '') +
        ' style="margin-top:3px"><span><b>' +
        label +
        '</b><br><span class="muted xs">' +
        sub +
        '</span></span></label>'
      );
    };
    var via =
      '<div class="sec">Payment via</div><div class="row" style="gap:10px;flex-wrap:wrap;margin-bottom:4px">' +
      radio(
        'offline',
        '1. Offline',
        'Cash, card or bank transfer recorded at the counter in the next step',
        !w.creditConflict && !w.viaLink,
        w.creditConflict,
      ) +
      radio(
        'online',
        '2. Online',
        why ? esc(why) : S.paymentSandbox
          ? 'Create an Easebuzz sandbox link for a test payment'
          : 'Send a payment link – the student is enrolled automatically when the parent pays',
        !w.creditConflict && !!w.viaLink,
        w.creditConflict || !!why,
      ) +
      '</div>';
    h = h.replace(
      /(<p class="muted sm">(?:Student ID will be generated|Existing Student ID)[\s\S]*?<\/p>)/,
      '$1' + via,
    );
  }
  if (w && !w.viaLink && w.step === 3) {
    // Counter payment step: instead of the "use Payments → Send payment link" message, offer the link right here
    // (same wizard, switched to payment-link mode; everything filled in so far is kept)
    var canLink = (w.opp || !S.paymentSandbox) && !wizOnlineBlocked(w, w.fee);
    h = h.replace(
      /<div class="banner" style="margin-top:12px">(?:(?!<\/?div)[\s\S])*?Payment gateway is not connected\.[^<]*<\/div>/,
      canLink
        ? '<div class="row" style="margin-top:12px;gap:10px;align-items:center"><button type="button" class="btn" data-act="wizToLink">' +
            ic('link') +
            ' Send payment link instead</button><span class="muted xs">The parent pays online; the student is enrolled automatically on payment.</span></div>'
        : '',
    );
  }
  if (!w || !w.viaLink) return h;
  var sandbox = wizCanTestCheckout(w, w.fee || w.calc?.f);
  var testOpportunity = w.opp && S.paymentSandbox;
  h = h.replace('3. Payment &amp; confirm', '3. Payment link').replace('3. Payment & confirm', '3. Payment link');
  var o = w.opp && oppById(w.opp);
  var student = w.mode === 'existing' ? stuById(w.stu) : w.d;
  var studentName = o?.student || [student?.first, student?.last].filter(Boolean).join(' ');
  h = h.replace(
    '<div class="step">',
    '<div class="banner" style="margin-bottom:12px">' +
      ic('link') +
      (sandbox ? '<span>Easebuzz sandbox checkout. Save the test enrolment to generate its payment link.</span>' :
      '<span>Payment link' + (studentName ? ' for <b>' + esc(studentName) + '</b>' : '') +
      (testOpportunity
        ? ' uses Easebuzz sandbox. Completing the test payment enrols the student in this CRM.</span>'
        : '. The student is enrolled automatically when payment is confirmed.</span>')) +
      '</div><div class="step">',
  );
  if (w.step === 3 && w.fee) {
    var c = calcFee(w.fee, w.disc, w.mode === 'new'),
      sch = buildSched(termById(w.term), c.total, TODAY),
      cur = w.fee.cur;
    var plan = w.linkPlan || (sch.length > 1 ? 'first' : 'full');
    var opt = function (v, label, sub) {
      return (
        '<label style="display:flex;gap:10px;align-items:flex-start;padding:10px 12px;border:1px solid var(--line);border-radius:8px;cursor:pointer;margin-bottom:8px"><input type="radio" name="plan" value="' +
        v +
        '" data-change="wizPlan"' +
        (plan === v ? ' checked' : '') +
        ' style="margin-top:3px"><span><b>' +
        label +
        '</b><br><span class="muted xs">' +
        sub +
        '</span></span></label>'
      );
    };
    var form =
      '<form id="wf3" data-submit="wizLink"><div class="sec" style="margin-top:0">' +
      (sandbox ? 'Sandbox checkout amount' : 'What the parent pays through the link') + '</div>' +
      (sch.length > 1
        ? opt(
            'first',
            'First instalment – ' + money(sch[0].amt, cur),
            esc(termName(w.term)) +
              ': the remaining ' +
              (sch.length - 1) +
              ' instalment' +
              (sch.length > 2 ? 's follow' : ' follows') +
              ' the payment schedule below',
          )
        : '') +
      opt('full', 'Full fee – ' + money(c.total, cur), 'Everything in one payment') +
      '<p class="muted xs">To switch between full payment and instalments, go Back and pick the payment term.</p></form>';
    h = h.replace(
      /<form id="wf3" data-submit="wizFinish">[\s\S]*?<\/form>(<div class="banner" style="margin-top:12px">[\s\S]*?<\/div>)?/,
      function () {
        return (
          form +
          '<div class="banner" style="margin-top:12px">' +
          ic('check') +
          (sandbox
            ? '<span>Open the sandbox link to complete a test payment.</span>'
            : testOpportunity
              ? '<span>Open the sandbox link to test payment and enrolment. Easebuzz does not charge real money.</span>'
              : '<span>Send the link to the parent by WhatsApp or e-mail. When they pay, CRM enrols the student, issues a receipt, and starts LMS delivery.</span>') +
          '</div>'
        );
      },
    );
    if (w.linkSaving) h = h.replace('data-act="wizNext"', 'data-act="wizNext" aria-busy="true"');
    h = h.replace('>Complete enrolment</button>', '>' + wizLinkButtonContent(sandbox, w.linkSaving) + '</button>');
  }
  return h;
};
CHG.wizPlan = function (el) {
  if (S.wiz) S.wiz.linkPlan = el.value;
};
var _wizFinish = SUB.wizFinish;
var _wizSaved = wizSaved;
wizSaved = function (w) {
  const order = w.pendingSave?.enrollmentId;
  const plan = S.wiz === w && S.route.page === 'wizard' && w.paymentDraft?.sandboxPlan;
  _wizSaved(w);
  if (!order || !plan) return;
  const first = enrById(order)?.sched?.[0];
  const owner = S;
  const route = S.route;
  req('POST', '/payments/links', { enrollmentId: order, amount: plan === 'first' ? first?.amt : undefined })
    .then((link) => {
      if (S !== owner) return;
      invalidatePaymentLinks();
      if (S.route === route) openModal('plink', { link });
    })
    .catch((error) => {
      if (S === owner && error.message !== 'Signed out') toast(error.message + ' Retry under Payments → Collect.', 'err');
    });
};
function wizLinkButtonContent(sandbox, saving) {
  if (saving) return '<span class="btn-spinner" aria-hidden="true"></span> Creating payment link…';
  return ic('link') + (sandbox ? ' Save and create sandbox link' : ' Create payment link');
}

SUB.wizLink = function (d, f) {
  var w = S.wiz;
  if (!w || !w.viaLink || !w.fee || w.linkSaving) return;
  var why = wizOnlineBlocked(w, w.fee);
  if (why) return toast(why, 'warn');
  var oppId = w.opp;
  var c = calcFee(w.fee, w.disc, w.mode === 'new'),
    sch = buildSched(termById(w.term), c.total, TODAY);
  var plan = sch.length > 1 ? d.plan || w.linkPlan || 'first' : 'full';
  if (wizCanTestCheckout(w, w.fee)) {
    _wizFinish({ amt: '0', sandboxPlan: plan }, f);
    if (w.pendingSave) return flush();
    return;
  }
  var amount = plan === 'full' ? c.total : sch[0].amt;
  const btn = document.querySelector('[data-act="wizNext"]');
  const state = S;
  const saved = new Map();
  w.linkSaving = true;
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.innerHTML = wizLinkButtonContent(false, true);
  }
  // Draft creation claims IDs synchronously. Let the browser paint the busy button first.
  return new Promise((resolve) => {
    const fallback = setTimeout(resolve, 100);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(fallback);
      resolve();
    }));
  })
    .then(() => flush())
    .then(function () {
      if (S !== state || S.wiz !== w) return;
      let changes = !oppId && w.walkInLinkDraft;
      if (!changes) {
        for (const key of Object.keys(COLL)) saved.set(key, JSON.stringify(S[key] || []));
        try {
          _wizFinish({ amt: '0', method: 'Cash', ref: '' }, f, { draft: true });
          applyRemaps();
          const draftTypes = ['students', 'enr', 'opps', 'leads', 'ms', 'notifs', 'audit'];
          changes = diff(true).changes.filter((change) => draftTypes.includes(change.coll) && change.op === 'upsert');
        } finally {
          for (const [key, snapshot] of saved) S[key] = JSON.parse(snapshot);
        }
        if (!changes.some((change) => change.coll === 'enr'))
          throw new Error('Check the enrolment details – the form is not complete');
        if (!oppId) w.walkInLinkDraft = changes;
      }
      const path = oppId ? '/opps/' + encodeURIComponent(oppId) + '/payment-link' : '/payments/walk-in-link';
      return req('POST', path, {
        changes: changes,
        amount: amount,
      }).then(function (r) {
        if (S !== state) return;
        invalidatePaymentLinks();
        if (S.wiz !== w) return;
        if (r.oppDoc) mergeDocs([{ coll: 'opps', doc: r.oppDoc }]);
        S.wiz = null;
        S.wizQ = '';
        if (oppId) {
          if (S.oppLinks) delete S.oppLinks[oppId];
          go('opp', { id: oppId });
        } else {
          go('payLinks');
        }
        openModal('plink', { link: r });
      });
    })
    .catch(function (e) {
      if (S === state) toast(e.message, 'err');
    })
    .finally(function () {
      w.linkSaving = false;
      if (S !== state || S.wiz !== w || S.route.page !== 'wizard') return;
      const currentButton = document.querySelector('[data-act="wizNext"]');
      if (!currentButton) return;
      currentButton.disabled = false;
      currentButton.removeAttribute('aria-busy');
      currentButton.innerHTML = wizLinkButtonContent(false, false);
    });
};
// Admissions board and decisions list: "Payment link" next to each "Enrol" button (same flow as the opportunity page)
['admPipeline', 'admDecisions'].forEach(function (page) {
  var orig = PAGES[page];
  if (!orig) return;
  PAGES[page] = function (rt) {
    var h = orig(rt);
    if (!S.oppLinkOn || !canShareLink()) return h;
    return h.replace(
      /<button class="btn sm primary"( style="margin-top:6px")? data-act="enrollOpp" data-id="([^"]+)">Enrol<\/button>/g,
      function (m, style, id) {
        return (
          m +
          ' <button class="btn sm"' +
          (style || '') +
          ' data-act="oppPayLink" data-id="' +
          id +
          '">' +
          ic('link') +
          ' Payment link</button>'
        );
      },
    );
  };
});
