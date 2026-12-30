/* B2B Engagement: schools and organisations, their pipeline, quotations, communication log and day plan.
   Two roles: B2B Sales Head (whole team, approves quotations) and B2B Sales Executive (own accounts only).
   The records live on the server (/api/v1/b2b); every change is sent there and the B2B data is loaded again.
   Rights: b2b, b2b_quotes, b2b_setup in Settings → Roles & Permissions. */
(function () {
  const HEAD = 'B2B Sales Head',
    EXEC = 'B2B Sales Executive',
    WON = 'Won',
    LOS = 'Lost';
  const tierK = (t) => ({ Strategic: 'crit', Key: 'warn', Standard: 'info', Nurture: '' })[t] || '';
  Object.assign(ICONS, {
    bld: 'M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16 M16 9h2a2 2 0 0 1 2 2v10 M2 21h20 M8 7h4 M8 11h4 M8 15h4',
    doc: 'M6 2h9l5 5v15H6z M14 2v6h6 M9 13h8 M9 17h8',
  });
  Object.assign(RES_LABEL, {
    b2b: 'B2B accounts & pipeline',
    b2b_quotes: 'B2B quotations',
    b2b_setup: 'B2B setup',
  });
  const isB2B = () => [HEAD, EXEC].includes(me().role);
  const isExec = () => me().role === EXEC;

  /* ---------- navigation ---------- */
  const G = (id) => GROUPS.find((g) => g.id === id);
  // The families' dashboard is a B2C screen: shown to users with lead access, named so next to the B2B one
  if (G('dash')) {
    G('dash').label = 'B2C Dashboard';
    G('dash').tabs[0][1] = 'B2C Dashboard';
    G('dash').tabs[0][3] = 'leads';
  }
  const at = GROUPS.findIndex((g) => g.id === 'appr');
  const dashTabs = [['b2bDash', 'B2B Dashboard', 'chart', 'b2b']],
    salesTabs = [
      ['b2bPipe', 'Pipeline', 'kanban', 'b2b'],
      ['b2bAccounts', 'Accounts & leads', 'bld', 'b2b'],
      ['b2bQuotes', 'Quotations', 'doc', 'b2b_quotes'],
      ['b2bPlan', 'Day plan', 'cal', 'b2b'],
      ['b2bActs', 'Communication log', 'phone', 'b2b'],
      ['b2bSetup', 'Setup & access', 'gear', 'b2b_setup'],
    ];
  GROUPS.splice(
    at < 0 ? GROUPS.length : at,
    0,
    { id: 'b2bdash', label: 'B2B Dashboard', icon: 'chart', tabs: dashTabs },
    { id: 'b2b', label: 'B2B Sales', icon: 'bld', tabs: salesTabs },
  );
  NAV.splice(at < 0 ? NAV.length : at, 0, ['B2B Dashboard', dashTabs], ['B2B Sales', salesTabs]);
  Object.assign(ACCESS, {
    b2bDash: ['b2b', 'V'],
    b2bPipe: ['b2b', 'V'],
    b2bAccounts: ['b2b', 'V'],
    b2bAccount: ['b2b', 'V'],
    b2bQuotes: ['b2b_quotes', 'V'],
    b2bQuote: ['b2b_quotes', 'V'],
    b2bQuoteEdit: ['b2b_quotes', 'C'],
    b2bPlan: ['b2b', 'V'],
    b2bActs: ['b2b', 'V'],
    b2bSetup: ['b2b_setup', 'V'],
  });
  Object.assign(PAGE_ALIAS, { b2bAccount: 'b2bAccounts', b2bQuote: 'b2bQuotes', b2bQuoteEdit: 'b2bQuotes' });
  // Users with B2B access see the menu in three sections: B2C · Families, B2B · Organisations, Common
  const sidebar0 = sidebar;
  window.sidebar = sidebar = function () {
    if (!can('b2b', 'V')) return sidebar0();
    const all = GROUPS.slice(),
      b2bIds = ['b2bdash', 'b2b'],
      common = ['acc', 'appr', 'hd', 'rep', 'set']; // finance, approvals, helpdesk, reports and settings serve both
    const part = (title, keep) => {
      GROUPS.length = 0;
      all.filter(keep).forEach((g) => GROUPS.push(g));
      let h = '';
      try {
        h = sidebar0();
      } finally {
        GROUPS.length = 0;
        all.forEach((g) => GROUPS.push(g));
      }
      return h ? `<h6 style="cursor:default">${title}</h6>${h}` : '';
    };
    return (
      part('B2C · Families', (g) => !b2bIds.includes(g.id) && !common.includes(g.id)) +
      part('B2B · Organisations', (g) => b2bIds.includes(g.id)) +
      part('Common', (g) => common.includes(g.id))
    );
  };
  // The B2B team starts on (and only has) the B2B screens
  const dash0 = PAGES.dashboard;
  PAGES.dashboard = function (rt) {
    if (!isB2B()) return dash0(rt);
    S.route = { page: 'b2bDash' };
    try {
      window.history.replaceState(
        null,
        '',
        window.location.pathname + window.location.search + routeHash('b2bDash', {}),
      );
    } catch (e) {}
    return PAGES.b2bDash(S.route);
  };

  /* ---------- data (from the server) ---------- */
  const ST = (window.B2B = window.B2B || {
    data: null,
    loading: false,
    err: '',
    f: { seg: '', tier: '', owner: '', country: '' },
    view: 'board',
    ov: { country: '', owner: '' },
    lf: { acc: '', type: '' },
    pday: null,
    pwho: null,
    draft: null,
  });
  function load(then) {
    if (ST.loading) return;
    ST.loading = true;
    req('GET', '/b2b')
      .then((d) => {
        ST.data = d;
        ST.err = '';
        if (then) then();
      })
      .catch((e) => {
        ST.err = e.message;
      })
      .then(() => {
        ST.loading = false;
        render();
      });
  }
  /** Send a change, load the B2B data again, then go on. */
  function send(method, path, body, ok, then) {
    return req(method, '/b2b' + path, body)
      .then((r) => {
        if (ok) toast(ok, 'ok');
        load(() => then && then(r));
        return r;
      })
      .catch((e) => {
        toast(e.message, 'err');
        throw e;
      });
  }
  const B = () => {
    const d = ST.data || {
      acc: [],
      opps: [],
      quotes: [],
      acts: [],
      plans: [],
      team: [],
      cfg: { stages: [], items: [], limit: 10 },
      lists: {},
    };
    return Object.assign(ST, d, { stages: d.cfg.stages, items: d.cfg.items, limit: d.cfg.limit });
  };
  const L = (k) => (B().lists || {})[k] || [];
  const ready = () => {
    if (ST.data) return '';
    if (!ST.loading && !ST.err) load();
    return ST.err
      ? ph('B2B', '') + card('', emptyBox('Could not load the B2B data', ST.err))
      : ph('B2B', '') + card('', emptyBox('Loading…', 'Collecting accounts, pipeline and quotations'));
  };

  /* ---------- helpers ---------- */
  const acc = (id) => B().acc.find((a) => a.id === id) || { contacts: [{}], name: id, country: 'UAE' },
    opp = (id) => B().opps.find((o) => o.id === id),
    quo = (id) => B().quotes.find((q) => q.id === id);
  const prob = (s) => (B().stages.find((x) => x.n === s) || { p: 0 }).p;
  const cur = () => 'INR'; // B2B is priced in Indian rupees (accounts in every country)
  /** An amount in INR (quotations saved before everything was in INR may be in AED). */
  const inrOf = (v, c) => (!c || c === 'INR' ? +v || 0 : ((+v || 0) * (S.fx[c] || 1)) / (S.fx.INR || 1));
  /** Active offerings: the ones that can be picked for an opportunity or a quotation line. */
  const offers = () => B().items.filter((i) => i.active !== false);
  const taxName = (a) => (a && a.country === 'UAE' ? 'VAT' : 'GST');
  const vis = () => B().opps.filter((o) => B().acc.some((a) => a.id === o.acc));
  const isOpen = (o) => o.stage !== WON && o.stage !== LOS;
  const aed = (o) => +o.value || 0; // opportunity values are in INR
  const sum = (a, f) => a.reduce((x, y) => x + f(y), 0);
  const short = (v) =>
    '₹ ' +
    (v >= 1e7
      ? (v / 1e7).toFixed(2) + ' Cr'
      : v >= 1e5
        ? (v / 1e5).toFixed(2) + ' L'
        : v >= 1e3
          ? Math.round(v / 1e3) + 'k'
          : Math.round(v));
  const idle = (o) => Math.floor((NOW - new Date(o.last)) / 864e5);
  const stalled = (o) => isOpen(o) && idle(o) >= 14;
  const late = (o) => o.nextAt && new Date(o.nextAt) < NOW;
  const stK = (s) =>
    s === WON ? 'ok' : s === LOS ? 'crit' : ['Negotiation', 'Agreement / PO'].includes(s) ? 'warn' : 'info';
  const latest = (oid) =>
    B()
      .quotes.filter((q) => q.opp === oid)
      .sort((a, b) => b.no - a.no || b.ver - a.ver)[0];
  const totals = (q) => {
    const sub = r2(sum(q.lines, (l) => l.qty * l.rate)),
      d = r2((sub * q.disc) / 100),
      net = r2(sub - d),
      tax = r2((net * q.tax) / 100);
    return { sub, d, net, tax, total: r2(net + tax) };
  };
  const qK = (s) =>
    ({
      Draft: '',
      'Pending approval': 'warn',
      Approved: 'info',
      Sent: 'info',
      Accepted: 'ok',
      Rejected: 'crit',
      Superseded: '',
    })[s];
  const sel = (name, chg, val, opts, all) =>
    `<select name="${name}" data-change="${chg}" aria-label="${all}"><option value="">${all}</option>${opts
      .map((o) => {
        const v = Array.isArray(o) ? o[0] : o,
          l = Array.isArray(o) ? o[1] : o;
        return `<option value="${esc(v)}"${v === val ? ' selected' : ''}>${esc(l)}</option>`;
      })
      .join('')}</select>`;
  const team = () => B().team.filter((s) => s.role === EXEC);
  const heads = () => B().team.filter((s) => s.role === HEAD);
  const owners = () => B().team.map((s) => [s.id, s.name]);
  const who = (id) => (B().team.find((s) => s.id === id) || {}).name || staffName(id);
  const countries = () => B().countries || ['UAE', 'India'];
  const scopeOf = (s) => {
    const a = B()
      .acc.filter((x) => x.owner === s.id)
      .map((x) => x.country);
    return [...new Set(a)].join(', ') || '—';
  };
  function tryStage(o, to) {
    if (!can('b2b', 'E')) return toast('Your role can view but not change B2B opportunities', 'warn');
    if (to === LOS) return openModal('bLost', { id: o.id });
    const q = latest(o.id),
      i = B().stages.findIndex((s) => s.n === to),
      pi = B().stages.findIndex((s) => s.n === 'Proposal & Quotation');
    if (i > pi && (!q || !['Sent', 'Accepted'].includes(q.status)))
      return toast('A sent quotation is needed before ' + to, 'warn');
    send(
      'POST',
      '/opps/' + o.id + '/stage',
      { to },
      to === 'Proposal & Quotation' && !q ? 'Stage moved. Create the quotation next.' : 'Moved to ' + to,
    ).catch(() => {});
  }
  ACT.bDrop = (d) => {
    const o = opp(d.id);
    if (o && o.stage !== d.to) tryStage(o, d.to);
  };

  /* ---------- dashboard ---------- */
  function stageRows(items, color) {
    const mx = Math.max(1, ...items.map((i) => i.v));
    return `<div class="bars">${items
      .map(
        (i) =>
          `<div class="bar" style="grid-template-columns:minmax(0,38%) 1fr 92px"><span class="lb">${esc(i.l)}</span><div class="tr"><i style="width:${(i.v / mx) * 100}%;background:${color}"></i></div><span class="vl">${i.v}${i.val != null ? ' · ' + short(i.val).replace('₹ ', '') : ''}</span></div>`,
      )
      .join('')}</div>`;
  }
  function nums(all) {
    const open = all.filter(isOpen),
      won = all.filter((o) => o.stage === WON),
      lost = all.filter((o) => o.stage === LOS);
    return {
      all,
      openL: open,
      open: open.length,
      pipe: sum(open, aed),
      wt: sum(open, (o) => (aed(o) * prob(o.stage)) / 100),
      won: sum(won, aed),
      wonN: won.length,
      rate: won.length + lost.length ? Math.round((won.length / (won.length + lost.length)) * 100) : 0,
      stages: B()
        .stages.filter((s) => s.n !== LOS)
        .map((s) => {
          const x = all.filter((o) => o.stage === s.n);
          return { l: s.n, v: x.length, val: sum(x, aed) };
        }),
    };
  }
  PAGES.b2bDash = () => {
    const wait = ready();
    if (wait) return wait;
    const D = B().ov,
      exec = isExec(),
      base = vis().filter(
        (o) => (!D.country || acc(o.acc).country === D.country) && (exec || !D.owner || acc(o.acc).owner === D.owner),
      ),
      y = nums(base);
    const target = sum(
      team().filter((s) => (exec ? s.id === S.user : !D.owner || s.id === D.owner)),
      (s) => s.target,
    );
    const att = y.openL.filter((o) => stalled(o) || late(o)).sort((a, b) => aed(b) - aed(a));
    const qs = B().quotes.filter((q) => base.some((o) => o.id === q.opp)),
      pend = qs.filter((q) => q.status === 'Pending approval'),
      sent = qs.filter((q) => q.status === 'Sent');
    const act =
      sel('country', 'bOvC', D.country, countries(), 'All countries') +
      (exec ? '' : sel('owner', 'bOvO', D.owner, owners(), 'Whole team'));
    const kp = `<div class="kpis">${kpi('Open pipeline', short(y.pipe), y.open + ' open deals', goA('b2bPipe'))}${kpi('Weighted forecast', short(y.wt), 'Value × stage probability', goA('b2bPipe'))}${kpi('Won vs target', short(y.won), target ? Math.round((y.won / target) * 100) + '% of ' + short(target) : 'No target set', goA('b2bPipe'))}${kpi('Win rate', y.rate + '%', y.wonN + ' won', goA('b2bPipe'))}${kpi(exec ? 'My quotes pending' : 'Quotes to approve', pend.length, sent.length + ' sent, awaiting client', goA('b2bQuotes'), pend.length ? 'warn' : '')}${kpi('Needs attention', att.length, 'Overdue or 14+ days idle', goA('b2bActs'), att.length ? 'warn' : '')}</div>`;
    const rows = team()
      .filter((s) => !D.owner || s.id === D.owner)
      .map((s) => ({ s, n: nums(base.filter((o) => acc(o.acc).owner === s.id)) }))
      .filter((r) => !D.country || r.n.all.length);
    const perf = card(
      'Sales team performance' +
        (heads().length
          ? ' · reports to ' +
            esc(
              heads()
                .map((h) => h.name)
                .join(', '),
            )
          : ''),
      table(
        'b2bTeam',
        [
          { h: 'Executive', f: (r) => `<b>${esc(r.s.name)}</b><div class="muted xs">${esc(scopeOf(r.s))}</div>` },
          { h: 'Open deals', f: (r) => r.n.open, r: 1 },
          { h: 'Pipeline', f: (r) => short(r.n.pipe), r: 1 },
          { h: 'Weighted', f: (r) => short(r.n.wt), r: 1 },
          { h: 'Won', f: (r) => short(r.n.won), r: 1 },
          { h: 'Target', f: (r) => (r.s.target ? short(r.s.target) : '—'), r: 1 },
          {
            h: 'Achieved',
            f: (r) =>
              r.s.target
                ? bdg(Math.round((r.n.won / r.s.target) * 100) + '%', r.n.won >= r.s.target ? 'ok' : 'warn')
                : '—',
            r: 1,
          },
          {
            h: 'Quotes sent',
            f: (r) =>
              B().quotes.filter((q) => acc(q.acc).owner === r.s.id && ['Sent', 'Accepted'].includes(q.status)).length,
            r: 1,
          },
          { h: 'Overdue follow-ups', f: (r) => r.n.openL.filter(late).length, r: 1 },
          {
            h: 'Activities (7 days)',
            f: (r) => B().acts.filter((x) => x.by === r.s.id && NOW - new Date(x.at) <= 7 * 864e5).length,
            r: 1,
          },
        ],
        rows,
        { all: 1, qg: 'b2bDash' },
      ),
      { np: 1 },
    );
    const attention = card(
      exec ? 'My deals needing attention' : 'Deals needing attention',
      table(
        'b2bAtt',
        [
          { h: 'Account', f: (o) => `<b>${esc(acc(o.acc).name)}</b>` },
          { h: 'Stage', f: (o) => bdg(o.stage, stK(o.stage)) },
          { h: 'Value', f: (o) => short(aed(o)), r: 1 },
          { h: 'Why', f: (o) => (stalled(o) ? bdg(idle(o) + ' days idle', 'warn') : bdg('Follow-up overdue', 'crit')) },
        ].concat(exec ? [] : [{ h: 'Owner', f: (o) => esc(who(acc(o.acc).owner)) }]),
        att,
        { ps: 6, row: (o) => goA('b2bAccount', { id: o.acc }), et: 'Nothing overdue', qg: 'b2bDash' },
      ),
      { np: 1 },
    );
    const approvals = card(
      exec ? 'My quotations in progress' : 'Quotations waiting for approval',
      table(
        'b2bDq',
        [{ h: 'Account', f: (q) => `<b>${esc(acc(q.acc).name)}</b>` }].concat(qcols()),
        exec ? qs.filter((q) => ['Draft', 'Pending approval', 'Approved', 'Sent'].includes(q.status)) : pend,
        { all: 1, row: (q) => goA('b2bQuote', { id: q.id }), et: 'Nothing waiting', qg: 'b2bDash' },
      ),
      { np: 1 },
    );
    const today = exec
      ? table(
          'b2bDmy',
          planCols(),
          B()
            .plans.filter((p) => p.by === S.user && p.date === TODAY)
            .sort((a, b) => a.time.localeCompare(b.time)),
          { all: 1, et: 'Nothing planned today', qg: 'b2bDash' },
        )
      : teamTable('b2bDteam', TODAY);
    return (
      ph(
        exec ? 'My B2B dashboard' : 'B2B Sales dashboard',
        exec ? 'Your accounts only. Values in INR.' : 'Schools and organisations only. Values in INR.',
        act,
      ) +
      kp +
      card(exec ? 'My plan for today' : 'Today: planned vs status', today, {
        np: 1,
        act: `<button class="btn sm" ${goA('b2bPlan')}>Open day plan</button>`,
      }) +
      '<div style="height:14px"></div>' +
      (exec ? '' : perf + '<div style="height:14px"></div>') +
      `<div class="grid g2">${card('Pipeline by stage · count and value', stageRows(y.stages, 'var(--c5)'))}${card(
        'Open pipeline by segment',
        stageRows(
          L('SEGMENTS').map((s) => {
            const z = y.openL.filter((o) => acc(o.acc).seg === s);
            return { l: s, v: z.length, val: sum(z, aed) };
          }),
          'var(--c4)',
        ),
      )}${attention}${approvals}</div>`
    );
  };
  CHG.bOvC = (el) => {
    B().ov.country = el.value;
    render();
  };
  CHG.bOvO = (el) => {
    B().ov.owner = el.value;
    render();
  };

  /* ---------- pipeline ---------- */
  const filt = () => {
    const f = B().f;
    return vis().filter((o) => {
      const a = acc(o.acc);
      return (
        (!f.seg || a.seg === f.seg) &&
        (!f.tier || a.tier === f.tier) &&
        (!f.owner || a.owner === f.owner) &&
        (!f.country || a.country === f.country)
      );
    });
  };
  const fbar = () => {
    const f = B().f;
    return `<div class="card" style="margin-bottom:14px"><div class="tb">${sel('seg', 'bF', f.seg, L('SEGMENTS'), 'All segments')}${sel('tier', 'bF', f.tier, L('TIERS'), 'All categories')}${isExec() ? '' : sel('owner', 'bF', f.owner, owners(), 'All owners')}${sel('country', 'bF', f.country, countries(), 'All countries')}</div></div>`;
  };
  CHG.bF = (el) => {
    B().f[el.name] = el.value;
    render();
  };
  const newBtn = () =>
    can('b2b', 'C') ? `<button class="btn primary" data-act="bNew">${ic('plus')} New B2B lead</button>` : '';
  PAGES.b2bPipe = () => {
    const wait = ready();
    if (wait) return wait;
    const os = filt(),
      v = B().view,
      drag = can('b2b', 'E');
    const board = `<div class="kb">${B()
      .stages.map((s) => {
        const x = os.filter((o) => o.stage === s.n);
        return `<div class="kcol" data-drop="bDrop" data-to="${esc(s.n)}" title="${esc(s.gate)}"><h4><span>${esc(s.n)} · ${s.p}%</span><span>${x.length}</span></h4><div class="muted xs" style="padding:0 12px 8px">${short(sum(x, aed))}</div><div class="kl">${
          x
            .map((o) => {
              const a = acc(o.acc),
                q = latest(o.id);
              return `<div class="kc" ${drag && isOpen(o) ? `draggable="true" data-drag="${o.id}"` : ''} ${goA('b2bAccount', { id: a.id })}><div class="n">${esc(a.name)}</div><div class="muted sm">${esc(o.offer)}</div><div style="margin:4px 0;font-weight:600">${money(o.value, cur(a))}</div><div class="row">${bdg(a.tier, tierK(a.tier))}${q ? bdg('Quote: ' + q.status, qK(q.status)) : ''}${stalled(o) ? bdg(idle(o) + 'd idle', 'warn') : ''}</div></div>`;
            })
            .join('') || '<div class="muted xs" style="padding:8px">None</div>'
        }</div></div>`;
      })
      .join('')}</div>`;
    const tbl = card(
      '',
      table(
        'b2bOpp',
        [
          { h: 'Account', f: (o) => `<b>${esc(acc(o.acc).name)}</b>`, s: (o) => acc(o.acc).name },
          { h: 'Segment', f: (o) => esc(acc(o.acc).seg) },
          { h: 'Category', f: (o) => bdg(acc(o.acc).tier, tierK(acc(o.acc).tier)) },
          { h: 'Stage', f: (o) => bdg(o.stage, stK(o.stage)), s: (o) => prob(o.stage) },
          { h: 'Value', f: (o) => money(o.value, cur(acc(o.acc))), r: 1, s: (o) => aed(o) },
          { h: 'Expected close', f: (o) => fD(o.exp), s: (o) => o.exp },
          { h: 'Next action', f: (o) => esc(o.next || o.lost) },
          { h: 'Owner', f: (o) => esc(who(acc(o.acc).owner)) },
        ],
        os,
        { ps: 15, row: (o) => goA('b2bAccount', { id: o.acc }) },
      ),
      { np: 1 },
    );
    return (
      ph(
        'B2B Pipeline',
        'Drag a card to change stage. Hover a column to see what is needed to enter it.',
        `<span class="seg"><a tabindex="0" class="${v === 'board' ? 'on' : ''}" data-act="bView" data-v="board">Board</a><a tabindex="0" class="${v === 'table' ? 'on' : ''}" data-act="bView" data-v="table">Table</a></span>${newBtn()}`,
      ) +
      fbar() +
      (v === 'board' ? board : tbl)
    );
  };
  ACT.bView = (d) => {
    B().view = d.v;
    render();
  };

  /* ---------- accounts ---------- */
  PAGES.b2bAccounts = () => {
    const wait = ready();
    if (wait) return wait;
    return (
      ph('B2B Accounts & Leads', 'Organisations we are engaging, with segment and category', newBtn()) +
      fbar() +
      card(
        '',
        table(
          'b2bAcc',
          [
            {
              h: 'Organisation',
              f: (o) =>
                `<b>${esc(acc(o.acc).name)}</b><div class="muted xs">${esc(acc(o.acc).city)}, ${esc(acc(o.acc).country)}</div>`,
              s: (o) => acc(o.acc).name,
            },
            { h: 'Segment', f: (o) => esc(acc(o.acc).seg), s: (o) => acc(o.acc).seg },
            {
              h: 'Category',
              f: (o) => bdg(acc(o.acc).tier, tierK(acc(o.acc).tier)),
              s: (o) => L('TIERS').indexOf(acc(o.acc).tier),
            },
            {
              h: 'Contact',
              f: (o) => {
                const c = acc(o.acc).contacts[0] || {};
                return esc(c.n || '') + '<div class="muted xs">' + esc(c.r || '') + '</div>';
              },
            },
            { h: 'Source', f: (o) => esc(acc(o.acc).src) },
            { h: 'Students', f: (o) => acc(o.acc).students || '—', r: 1 },
            { h: 'Stage', f: (o) => bdg(o.stage, stK(o.stage)) },
            { h: 'Last contact', f: (o) => rel(o.last), s: (o) => o.last },
            { h: 'Owner', f: (o) => esc(who(acc(o.acc).owner)) },
          ],
          filt(),
          {
            ps: 12,
            row: (o) => goA('b2bAccount', { id: o.acc }),
            et: 'No accounts yet',
            ed: can('b2b', 'C') ? 'Use “New B2B lead” to add the first school or organisation.' : '',
          },
        ),
        { np: 1 },
      )
    );
  };
  PAGES.b2bAccount = (rt) => {
    const wait = ready();
    if (wait) return wait;
    const a = B().acc.find((x) => x.id === rt.id);
    if (!a)
      return (
        ph('Account not found', '') + card('', emptyBox('This account does not exist or is outside your access', ''))
      );
    const o = B().opps.find((x) => x.acc === a.id),
      qs = B()
        .quotes.filter((q) => q.acc === a.id)
        .sort((p, q) => q.no - p.no || q.ver - p.ver),
      E = can('b2b', 'E');
    const si = B().stages.findIndex((s) => s.n === o.stage);
    const steps = `<div class="step">${B()
      .stages.filter((s) => s.n !== LOS)
      .map(
        (s, i) =>
          `<div class="${s.n === o.stage ? 'on' : o.stage !== LOS && i < si ? 'dn' : ''}" ${E && isOpen(o) && s.n !== o.stage ? `data-act="bStep" data-id="${o.id}" data-to="${esc(s.n)}" style="cursor:pointer" title="${esc(s.gate)}"` : ''}>${esc(s.n)}</div>`,
      )
      .join('')}${o.stage === LOS ? '<div class="on">Lost: ' + esc(o.lost) + '</div>' : ''}</div>`;
    const act = `${E ? `<button class="btn" data-act="bLog" data-id="${a.id}">Add communication</button><button class="btn" data-act="bEdit" data-id="${a.id}">Edit</button>${isOpen(o) ? `<button class="btn danger" data-act="bStep" data-id="${o.id}" data-to="Lost">Mark lost</button>` : ''}` : ''}${can('b2b_quotes', 'C') && isOpen(o) ? `<button class="btn primary" data-act="bQNew" data-id="${o.id}">${ic('plus')} Create quotation</button>` : ''}`;
    return (
      `<div class="muted sm" style="margin-bottom:8px"><a ${goA('b2bAccounts')}>B2B accounts</a> / ${a.id}</div>` +
      ph(a.name, `${esc(a.seg)} · ${bdg(a.tier, tierK(a.tier))} · ${esc(a.city)}, ${esc(a.country)}`, act) +
      steps +
      `<div class="grid g2">${card(
        'Opportunity',
        dl([
          ['Title', esc(o.title)],
          ['Value', money(o.value, cur(a)) + ' · ' + esc(o.stage) + ' (' + prob(o.stage) + '%)'],
          ['Expected close', fD(o.exp)],
          ['Next action', esc(o.next)],
          ['Follow-up', o.nextAt ? fDT(o.nextAt) : ''],
          ['To enter this stage', esc((B().stages[si] || {}).gate)],
          ['Owner', esc(who(a.owner))],
          ['Source', esc(a.src)],
        ]),
      )}
  ${card(
    'Contacts',
    `<div class="list">${a.contacts.map((c) => `<div><span><b>${esc(c.n)}</b> <span class="muted">${esc(c.r)}</span><div class="muted xs">${esc(c.ph)}${c.em ? ' · ' + esc(c.em) : ''}</div></span>${c.dm ? bdg('Decision maker', 'ok') : ''}</div>`).join('')}</div>`,
    { np: 1, act: E ? `<button class="btn sm" data-act="bContact" data-id="${a.id}">Add contact</button>` : '' },
  )}
  ${card('Quotations', table('b2bAq', qcols(), qs, { all: 1, row: (q) => goA('b2bQuote', { id: q.id }), et: 'No quotation yet', qg: 'b2bAcc' }), { np: 1 })}
  ${card('Stage history', timeline((o.hist || []).map((h) => ({ at: h.at, by: who(h.by), text: h.text }))))}</div>
  <div style="margin-top:14px">${card(
    'Communication log · ' + esc(a.name),
    table('b2bClog', logCols(), logsFor(a.id), { ps: 8, et: 'No communication logged yet', qg: 'b2bAcc' }),
    {
      np: 1,
      act: E
        ? `<button class="btn sm primary" data-act="bLog" data-id="${a.id}">${ic('plus')} Add communication</button>`
        : '',
    },
  )}</div>
  <div style="margin-top:14px">${card(
    'Planned activities',
    table(
      'b2bCplan',
      planCols(true),
      B()
        .plans.filter((p) => p.acc === a.id)
        .sort((x, y) => (y.date + y.time).localeCompare(x.date + x.time)),
      { ps: 6, et: 'Nothing planned', qg: 'b2bAcc' },
    ),
    {
      np: 1,
      act:
        can('b2b', 'C') && isOpen(o)
          ? `<button class="btn sm" data-act="bPlanNew" data-id="${a.id}">Plan activity</button>`
          : '',
    },
  )}</div>`
    );
  };
  ACT.bStep = (d) => tryStage(opp(d.id), d.to);
  Object.assign(ACT, {
    bNew: () => openModal('bForm', {}),
    bEdit: (d) => openModal('bForm', { id: d.id }),
    bLog: (d) => openModal('bLog', { id: d.id }),
    bContact: (d) => openModal('bContact', { id: d.id }),
  });
  MODALS.bForm = (m) => {
    const a = m.id ? acc(m.id) : null,
      o = a && B().opps.find((x) => x.acc === a.id);
    return {
      title: a ? 'Edit B2B account' : 'New B2B lead',
      size: 'lg',
      form: 'bForm',
      ok: a ? 'Save' : 'Create lead',
      body: `<input type="hidden" name="id" value="${a ? a.id : ''}"><div class="fgrid">${F('Organisation name', 'name', { v: a ? a.name : '', req: 1, full: 1 })}${F('Segment', 'seg', { opts: L('SEGMENTS'), v: a ? a.seg : L('SEGMENTS')[0] })}${F('Category', 'tier', { opts: L('TIERS'), v: a ? a.tier : 'Standard' })}${F('Country', 'country', { opts: countries(), v: a ? a.country : countries()[0], dis: !!a })}${F('City', 'city', { v: a ? a.city : '', req: 1 })}${F('Source', 'src', { opts: L('SOURCES'), v: a ? a.src : L('SOURCES')[0] })}${F(
        'Owner',
        'owner',
        {
          opts: owners(),
          v: a ? a.owner : isExec() ? S.user : (team()[0] || {}).id || S.user,
          dis: isExec(),
          help: isExec() ? 'Only the Sales Head can reassign' : '',
        },
      )}${F('Approx. students', 'students', { t: 'number', min: 0, v: a ? a.students : '' })}${
        a
          ? ''
          : `<div class="sec">Primary contact</div>${F('Name', 'cn', { req: 1 })}${F('Designation', 'cr', { req: 1 })}${F('Phone', 'cph', { req: 1 })}${F('E-mail', 'cem', { t: 'email' })}`
      }<div class="sec">Opportunity</div>${F('Offering', 'offer', {
        opts: offers()
          .map((i) => i.name)
          .concat(o && !offers().some((i) => i.name === o.offer) ? [o.offer] : []),
        v: o ? o.offer : (offers()[0] || {}).name,
      })}${F('Estimated value (INR)', 'value', { t: 'number', min: 0, v: o ? o.value : '', req: 1 })}${F('Next action', 'next', { v: o ? o.next : 'Book an introduction meeting', full: 1 })}</div>`,
    };
  };
  SUB.bForm = (d, f) => {
    if (!need(f, d, d.id ? ['name', 'city', 'value'] : ['name', 'city', 'cn', 'cr', 'cph', 'value'])) return;
    if (d.id) send('PUT', '/accounts/' + d.id, d, 'Saved', () => closeModal()).catch(() => {});
    else
      send('POST', '/accounts', d, 'B2B lead created', (r) => {
        S.modal = null;
        go('b2bAccount', { id: r.id });
      }).catch(() => {});
  };
  MODALS.bContact = (m) => ({
    title: 'Add contact',
    form: 'bContact',
    ok: 'Add',
    body: `<input type="hidden" name="id" value="${m.id}"><div class="fgrid">${F('Name', 'n', { req: 1 })}${F('Designation', 'r', { req: 1 })}${F('Phone', 'ph', {})}${F('E-mail', 'em', { t: 'email' })}${F('Decision maker?', 'dm', { opts: ['No', 'Yes'], v: 'No' })}</div>`,
  });
  SUB.bContact = (d, f) => {
    if (!need(f, d, ['n', 'r'])) return;
    send('POST', '/accounts/' + d.id + '/contacts', d, 'Contact added', () => closeModal()).catch(() => {});
  };

  /* ---------- communication log ---------- */
  const inPerson = (t) => ['Client meeting', 'School visit', 'Demo'].includes(t);
  const OUTS = [
    'Interested',
    'Asked for proposal',
    'Awaiting internal approval',
    'Callback requested',
    'No answer',
    'Not interested',
  ];
  const IP_OUTS = [
    'Interested',
    'Asked for proposal',
    'Follow-up meeting agreed',
    'Awaiting internal approval',
    'Not interested',
  ];
  const logsFor = (id) =>
    B()
      .acts.filter((x) => x.acc === id)
      .sort((a, b) => new Date(b.at) - new Date(a.at));
  function logCols(withAcc) {
    return [{ h: 'Date & time', f: (x) => fDT(x.at), s: (x) => x.at }]
      .concat(
        withAcc
          ? [{ h: 'School / organisation', f: (x) => `<b>${esc(acc(x.acc).name)}</b>`, s: (x) => acc(x.acc).name }]
          : [],
      )
      .concat([
        {
          h: 'Type',
          f: (x) =>
            bdg(x.type, x.type === 'Call' ? 'info' : '') +
            '<div class="muted xs">' +
            esc(
              [x.dir, x.dur ? x.dur + ' min' : '', x.mode, x.prog, x.aud ? x.aud + ' attended' : '']
                .filter(Boolean)
                .join(' · '),
            ) +
            '</div>',
        },
        {
          h: 'Contact',
          f: (x) =>
            esc(x.contact || '—') +
            (x.others ? '<div class="muted xs">Also: ' + esc(x.others) + '</div>' : '') +
            (x.lof ? '<div class="muted xs">LOF: ' + esc(x.lof) + '</div>' : ''),
        },
        {
          h: 'Discussion',
          f: (x) =>
            `<div style="min-width:220px">${x.subj ? '<b>' + esc(x.subj) + '</b><br>' : ''}${esc(x.text)}</div>`,
        },
        { h: 'Outcome', f: (x) => esc(x.outcome || '—') },
        { h: 'Next follow-up', f: (x) => (x.fu ? fDT(x.fu) : '—') },
        { h: 'Logged by', f: (x) => esc(who(x.by)) },
      ]);
  }
  MODALS.bLog = (m) => {
    const a = acc(m.id),
      o = B().opps.find((z) => z.acc === a.id),
      v = m.v || {},
      t = v.type || 'Call',
      ip = inPerson(t),
      msg = t === 'Email' || t === 'WhatsApp',
      dirs = msg ? ['Sent', 'Received'] : ['Outgoing', 'Incoming'];
    const whoF = F(
      ip ? 'Met with' : msg ? (v.dir === 'Received' ? 'Received from' : 'Sent to') : 'Spoke with',
      'contact',
      { opts: a.contacts.map((c) => c.n), v: v.contact },
    );
    let own = '';
    if (t === 'Call')
      own =
        F('Direction', 'dir', { opts: dirs, v: v.dir }) +
        whoF +
        F('Duration (minutes)', 'dur', { t: 'number', min: 0, v: v.dur });
    else if (msg)
      own =
        F('Direction', 'dir', { opts: dirs, v: v.dir, chg: 'bLogType' }) +
        whoF +
        (t === 'Email' ? F('Subject', 'subj', { v: v.subj, full: 1 }) : '');
    else
      own =
        whoF +
        F('Other attendees from the school', 'others', { v: v.others, ph: 'Names or roles' }) +
        F('Attended by (LOF)', 'lof', { v: v.lof == null ? me().name : v.lof }) +
        (t === 'Client meeting' ? F('Meeting mode', 'mode', { opts: ['In person', 'Online'], v: v.mode }) : '') +
        (t === 'Demo'
          ? F('Programme demonstrated', 'prog', { opts: offers().map((i) => i.name), v: v.prog || o.offer }) +
            F('Number who attended', 'aud', { t: 'number', min: 0, v: v.aud })
          : '');
    const outs = ip ? IP_OUTS : OUTS;
    return {
      title: 'Add communication – ' + a.name,
      size: 'lg',
      form: 'bLog',
      ok: 'Save to log',
      body: `<input type="hidden" name="id" value="${m.id}"><div class="fgrid">${F('Type', 'type', { opts: L('COMM_TYPES'), v: t, chg: 'bLogType' })}${own}${F('Outcome', 'outcome', { opts: outs, v: outs.includes(v.outcome) ? v.outcome : '', blank: 'Select outcome', req: 1 })}${F('Next follow-up', 'at', { t: 'datetime-local', v: v.at })}${F(
        t === 'Demo'
          ? 'Feedback & discussion'
          : t === 'School visit'
            ? 'Visit notes'
            : ip
              ? 'Meeting notes'
              : msg
                ? 'Summary of message'
                : 'Discussion notes',
        'text',
        { t: 'textarea', req: 1, full: 1, v: v.text },
      )}${F('Next action', 'next', { full: 1, v: v.next, help: 'With a follow-up date, this is added to the day plan of the account owner' })}</div>`,
    };
  };
  CHG.bLogType = (el) => {
    if (!S.modal || S.modal.t !== 'bLog') return;
    const name = el.name;
    S.modal.v = Object.assign({}, S.modal.v, fd(el.form));
    render();
    const n = document.getElementById('f_' + name);
    if (n) n.focus();
  };
  SUB.bLog = (d, f) => {
    if (!need(f, d, ['outcome', 'text'])) return;
    const body = Object.assign({}, d, { fu: d.at ? locIso(d.at) : null });
    send('POST', '/accounts/' + d.id + '/logs', body, 'Added to communication log', () => closeModal()).catch(() => {});
  };
  MODALS.bLost = (m) => ({
    title: 'Mark as lost',
    size: 'sm2',
    form: 'bLost',
    ok: 'Mark lost',
    danger: 1,
    body: `<input type="hidden" name="id" value="${m.id}">${F('Reason', 'why', { opts: L('LOST_REASONS'), blank: 'Select reason', req: 1 })}`,
  });
  SUB.bLost = (d, f) => {
    if (!need(f, d, ['why'])) return;
    send('POST', '/opps/' + d.id + '/stage', { to: LOS, reason: d.why }, 'Marked as lost', () => closeModal()).catch(
      () => {},
    );
  };
  PAGES.b2bActs = () => {
    const wait = ready();
    if (wait) return wait;
    const F_ = B().lf,
      accs = B().acc;
    const rows = B()
      .acts.filter((x) => (!F_.acc || x.acc === F_.acc) && (!F_.type || x.type === F_.type))
      .sort((a, b) => new Date(b.at) - new Date(a.at));
    return (
      ph('Communication log', 'Every call, meeting, visit and message, school by school') +
      `<div class="card" style="margin-bottom:14px"><div class="tb">${sel(
        'acc',
        'bLF',
        F_.acc,
        accs.map((a) => [a.id, a.name]),
        'All schools & organisations',
      )}${sel('type', 'bLF', F_.type, L('COMM_TYPES'), 'All types')}${F_.acc && can('b2b', 'E') ? `<button class="btn primary" data-act="bLog" data-id="${F_.acc}">${ic('plus')} Add communication</button>` : ''}</div></div>` +
      card(
        '',
        table('b2bAllLog', logCols(true), rows, {
          ps: 12,
          row: (x) => goA('b2bAccount', { id: x.acc }),
          et: 'No communication logged',
        }),
        { np: 1 },
      )
    );
  };
  CHG.bLF = (el) => {
    B().lf[el.name] = el.value;
    delete S.tbl.b2bAllLog;
    render();
  };

  /* ---------- day plan ---------- */
  const pK = (p) =>
    p.status === 'Done'
      ? 'ok'
      : p.status === 'Not done'
        ? 'crit'
        : p.status === 'Rescheduled'
          ? 'warn'
          : p.date < TODAY
            ? 'crit'
            : 'info';
  const pL = (p) =>
    p.status !== 'Planned' ? p.status : p.date < TODAY ? 'Not updated' : p.date > TODAY ? 'Planned' : 'Pending';
  function tally(list) {
    const done = list.filter((p) => p.status === 'Done').length;
    return {
      planned: list.length,
      done,
      nd: list.filter((p) => p.status === 'Not done').length,
      re: list.filter((p) => p.status === 'Rescheduled').length,
      open: list.filter((p) => p.status === 'Planned').length,
      pct: list.length ? Math.round((done / list.length) * 100) : 0,
    };
  }
  function planCols(withDate) {
    return [
      {
        h: withDate ? 'When' : 'Time',
        f: (p) => (withDate ? fD(p.date + 'T12:00:00+04:00') + ', ' : '') + p.time,
        s: (p) => p.date + p.time,
      },
      { h: 'School / organisation', f: (p) => `<a ${goA('b2bAccount', { id: p.acc })}>${esc(acc(p.acc).name)}</a>` },
      { h: 'Activity', f: (p) => esc(p.type) },
      { h: 'Planned purpose', f: (p) => esc(p.purpose) },
      { h: 'Status', f: (p) => bdg(pL(p), pK(p)) },
      { h: 'End-of-day remark', f: (p) => esc(p.result || '—') },
      {
        h: '',
        f: (p) =>
          p.by === S.user && p.status === 'Planned' && p.date <= TODAY
            ? `<button class="btn sm primary" data-act="bPlanUp" data-id="${p.id}">Update status</button>`
            : '',
      },
    ];
  }
  function teamTable(id, day) {
    const rows = team().map((s) => ({ s, t: tally(B().plans.filter((p) => p.by === s.id && p.date === day)) }));
    return table(
      id,
      [
        { h: 'Sales executive', f: (r) => `<b>${esc(r.s.name)}</b>` },
        { h: 'Planned', f: (r) => r.t.planned, r: 1 },
        { h: 'Done', f: (r) => r.t.done, r: 1 },
        { h: 'Not done', f: (r) => r.t.nd, r: 1 },
        { h: 'Rescheduled', f: (r) => r.t.re, r: 1 },
        { h: day < TODAY ? 'Not updated' : 'Pending', f: (r) => r.t.open, r: 1 },
        {
          h: 'Completion',
          f: (r) =>
            r.t.planned
              ? bdg(r.t.pct + '%', r.t.pct >= 80 ? 'ok' : r.t.pct >= 50 ? 'warn' : 'crit')
              : bdg('No plan', 'crit'),
          r: 1,
        },
      ],
      rows,
      {
        all: 1,
        row: (r) => `data-act="bPwho" data-id="${r.s.id}" data-day="${day}"`,
        et: 'No B2B Sales Executives yet',
        qg: id === 'b2bPteam' ? 'b2bPlan' : 'b2bDash',
      },
    );
  }
  PAGES.b2bPlan = () => {
    const wait = ready();
    if (wait) return wait;
    const day = B().pday || TODAY,
      exec = isExec(),
      w = exec ? S.user : B().pwho;
    const list = B()
        .plans.filter((p) => p.date === day && (w ? p.by === w : true))
        .sort((a, b) => a.time.localeCompare(b.time)),
      t = tally(list);
    const act = `<input class="fi" type="date" id="pday" data-change="bPday" value="${day}" aria-label="Plan date">${day !== TODAY ? `<button class="btn" data-act="bToday">Today</button>` : ''}${
      can('b2b', 'C') ? `<button class="btn primary" data-act="bPlanNew">${ic('plus')} Plan activity</button>` : ''
    }${
      exec
        ? ''
        : sel(
            'who',
            'bPwhoSel',
            B().pwho || '',
            team().map((s) => [s.id, s.name]),
            'All executives',
          )
    }`;
    const kp = `<div class="kpis">${kpi('Planned', t.planned, fD(day + 'T12:00:00+04:00'), '')}${kpi('Done', t.done, t.pct + '% of plan', '')}${kpi('Not done', t.nd, 'With reason', '', t.nd ? 'crit' : '')}${kpi('Rescheduled', t.re, 'Moved to a new date', '')}${kpi(day < TODAY ? 'Not updated' : 'Pending', t.open, day < TODAY ? 'No end-of-day status' : 'Status still to be entered', '', t.open ? 'warn' : '')}</div>`;
    return (
      ph(
        exec ? 'My day plan' : 'Team day plan',
        exec
          ? 'Plan the day, then record what happened to each activity.'
          : 'Planned activities against end-of-day status, by sales executive. Select a row to see one person.',
        act,
      ) +
      kp +
      (exec
        ? ''
        : card('Planned vs status by executive', teamTable('b2bPteam', day), { np: 1 }) +
          '<div style="height:14px"></div>') +
      card(
        w ? 'Activities · ' + esc(who(w)) : 'All activities',
        table('b2bPlist', exec ? planCols() : [{ h: 'Executive', f: (p) => esc(who(p.by)) }].concat(planCols()), list, {
          all: 1,
          et: 'Nothing planned for this day',
          qg: 'b2bPlan',
        }),
        { np: 1 },
      )
    );
  };
  CHG.bPday = (el) => {
    B().pday = el.value || null;
    setTimeout(render, 0);
  };
  ACT.bToday = () => {
    B().pday = null;
    render();
  };
  CHG.bPwhoSel = (el) => {
    B().pwho = el.value || null;
    render();
  };
  ACT.bPwho = (d) => {
    B().pwho = d.id;
    B().pday = d.day;
    go('b2bPlan');
  };
  ACT.bPlanNew = (d) => openModal('bPlan', { acc: d.id });
  ACT.bPlanUp = (d) => openModal('bPlanUp', { id: d.id });
  MODALS.bPlan = (m) => {
    const accs = vis()
      .filter(isOpen)
      .map((o) => [o.acc, acc(o.acc).name]);
    return {
      title: 'Plan an activity',
      form: 'bPlan',
      ok: 'Add to plan',
      body: `<div class="fgrid">${F('School / organisation', 'acc', { opts: accs, v: m.acc || '', blank: 'Select', req: 1, full: 1 })}${F('Date', 'date', { t: 'date', v: B().pday && B().pday >= TODAY ? B().pday : TODAY, req: 1 })}${F('Time', 'time', { t: 'time', v: '10:00', req: 1 })}${F('Activity', 'type', { opts: L('COMM_TYPES') })}${F('Purpose', 'purpose', { req: 1, full: 1, ph: 'What you want to achieve' })}</div>`,
    };
  };
  SUB.bPlan = (d, f) => {
    if (!need(f, d, ['acc', 'date', 'time', 'purpose'])) return;
    if (d.date < TODAY) return setErr(f, 'date', 'Plan for today or a later date');
    send('POST', '/plans', d, 'Added to plan', () => closeModal()).catch(() => {});
  };
  MODALS.bPlanUp = (m) => {
    const p = B().plans.find((x) => x.id === m.id);
    return {
      title: 'Update status – ' + acc(p.acc).name,
      form: 'bPlanUp',
      ok: 'Save status',
      body: `<input type="hidden" name="id" value="${p.id}"><p class="muted sm" style="margin-top:0">${esc(p.type)} at ${p.time}: ${esc(p.purpose)}</p><div class="fgrid">${F('Status', 'status', { opts: L('PLAN_STATUS'), blank: 'Select status', req: 1 })}${F('New date (if rescheduled)', 'date', { t: 'date' })}${F('What happened / reason', 'result', { t: 'textarea', req: 1, full: 1 })}</div><p class="muted xs">“Done” is also added to the school’s communication log.</p>`,
    };
  };
  SUB.bPlanUp = (d, f) => {
    if (!need(f, d, ['status', 'result'])) return;
    send('PUT', '/plans/' + d.id, d, 'Status saved', () => closeModal()).catch(() => {});
  };

  /* ---------- quotations ---------- */
  function qcols() {
    return [
      { h: 'Quotation', f: (q) => `<span class="mono" style="white-space:nowrap">${q.id}</span>`, s: (q) => q.id },
      { h: 'Date', f: (q) => fD(q.date), s: (q) => q.date },
      { h: 'Total incl. tax', f: (q) => money(totals(q).total, q.cur), r: 1, s: (q) => inrOf(totals(q).total, q.cur) },
      { h: 'Discount', f: (q) => q.disc + '%', r: 1 },
      { h: 'Status', f: (q) => bdg(q.status, qK(q.status)) },
    ];
  }
  PAGES.b2bQuotes = () => {
    const wait = ready();
    if (wait) return wait;
    const qs = B()
      .quotes.slice()
      .sort((a, b) => new Date(b.date) - new Date(a.date));
    const c = qcols();
    c.splice(1, 0, { h: 'Account', f: (q) => `<b>${esc(acc(q.acc).name)}</b>`, s: (q) => acc(q.acc).name });
    const add = can('b2b_quotes', 'C')
      ? `<select data-change="bQPick" aria-label="Create quotation for"><option value="">+ New quotation for…</option>${vis()
          .filter(isOpen)
          .map((o) => `<option value="${o.id}">${esc(acc(o.acc).name)}</option>`)
          .join('')}</select>`
      : '';
    const n = (s) => qs.filter((q) => q.status === s);
    return (
      ph('B2B Quotations', 'Create, approve, send and revise quotations', add) +
      `<div class="kpis">${['Draft', 'Pending approval', 'Sent', 'Accepted']
        .map((s) =>
          kpi(
            s,
            n(s).length,
            short(sum(n(s), (q) => inrOf(totals(q).total, q.cur))),
            '',
            s === 'Pending approval' && n(s).length ? 'warn' : '',
          ),
        )
        .join('')}</div>` +
      card('', table('b2bQ', c, qs, { ps: 12, row: (q) => goA('b2bQuote', { id: q.id }), et: 'No quotations yet' }), {
        np: 1,
      })
    );
  };
  CHG.bQPick = (el) => {
    if (el.value) ACT.bQNew({ id: el.value });
  };
  ACT.bQNew = (d) => {
    const o = opp(d.id),
      a = acc(o.acc),
      it = offers().find((i) => i.name === o.offer) || offers()[0];
    B().draft = {
      opp: o.id,
      acc: a.id,
      cur: cur(a),
      tax: (B().cfg.tax || {})[a.country] || 0,
      lines: [
        {
          item: it.id,
          name: it.name,
          unit: it.unit,
          qty: /student/.test(it.unit) ? a.students || 1 : 1,
          rate: it.inr,
        },
      ],
      disc: 0,
      valid: 30,
      terms: L('QUOTE_TERMS')[0],
      notes: '',
      rev: null,
    };
    go('b2bQuoteEdit');
  };
  PAGES.b2bQuoteEdit = () => {
    const wait = ready();
    if (wait) return wait;
    const d = B().draft;
    if (!d) return ph('No draft open', '') + `<button class="btn" ${goA('b2bQuotes')}>Back to quotations</button>`;
    const a = acc(d.acc),
      t = totals(d),
      over = d.disc > B().limit;
    const inp = (i, k, v, w) =>
      `<input class="fi" type="number" min="0" step="any" id="q_${k}${i}" data-change="bQL" data-i="${i}" data-k="${k}" value="${v}" style="width:${w}px;text-align:right" aria-label="${k}">`;
    return (
      ph(
        (d.rev ? 'Revise ' : d.edit ? 'Edit ' : 'New ') + 'quotation',
        esc(a.name) + ' · ' + d.cur + ' · ' + taxName(a) + ' ' + d.tax + '%',
        `<button class="btn" data-act="bQCancel">Cancel</button><button class="btn" data-act="bQSave">Save draft</button><button class="btn primary" data-act="bQSubmit">${over ? 'Submit for approval' : 'Save as approved'}</button>`,
      ) +
      card(
        'Line items',
        `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Offering</th><th>Unit</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Amount</th><th></th></tr></thead><tbody>${d.lines
          .map(
            (l, i) =>
              `<tr><td><select class="fi" data-change="bQL" data-i="${i}" data-k="item" id="q_item${i}" aria-label="Offering">${B()
                .items.filter((x) => x.active !== false || x.id === l.item)
                .map(
                  (x) => `<option value="${x.id}"${x.id === l.item ? ' selected' : ''}>${esc(x.name)}</option>`,
                )
                .join(
                  '',
                )}</select></td><td class="muted">${esc(l.unit)}</td><td class="r">${inp(i, 'qty', l.qty, 80)}</td><td class="r">${inp(i, 'rate', l.rate, 110)}</td><td class="r num">${money(l.qty * l.rate, d.cur)}</td><td>${
                d.lines.length > 1
                  ? `<button class="btn sm" data-act="bQDel" data-i="${i}" aria-label="Remove line">×</button>`
                  : ''
              }</td></tr>`,
          )
          .join(
            '',
          )}</tbody></table></div><div style="padding:10px 14px"><button class="btn sm" data-act="bQAdd">${ic('plus')} Add line</button></div>`,
        { np: 1 },
      ) +
      `<div class="grid g2" style="margin-top:14px">${card(
        'Terms',
        `<div class="fgrid">${F('Discount %', 'disc', { t: 'number', min: 0, v: d.disc, chg: 'bQH' })}${F('Valid for (days)', 'valid', { t: 'number', min: 1, v: d.valid, chg: 'bQH' })}${F(
          'Payment terms',
          'terms',
          {
            v: d.terms,
            opts: L('QUOTE_TERMS'),
            chg: 'bQH',
            full: 1,
          },
        )}${F('Notes / scope', 'notes', { t: 'textarea', v: d.notes, chg: 'bQH', full: 1 })}</div>${
          over
            ? `<div class="banner" style="margin-top:10px">Discount is above ${B().limit}%, so the Sales Head must approve before it can be sent.</div>`
            : ''
        }`,
      )}${card(
        'Summary',
        dl([
          ['Subtotal', money(t.sub, d.cur)],
          ['Discount', money(t.d, d.cur)],
          ['Net', money(t.net, d.cur)],
          [taxName(a) + ' ' + d.tax + '%', money(t.tax, d.cur)],
          ['Total', `<b style="font-size:17px">${money(t.total, d.cur)}</b>`],
        ]),
      )}</div>`
    );
  };
  CHG.bQL = (el) => {
    const d = B().draft,
      l = d.lines[+el.dataset.i],
      k = el.dataset.k;
    if (k === 'item') {
      const it = B().items.find((x) => x.id === el.value);
      Object.assign(l, { item: it.id, name: it.name, unit: it.unit, rate: it.inr });
    } else l[k] = Math.max(0, +el.value || 0);
    setTimeout(render, 0);
  };
  CHG.bQH = (el) => {
    const d = B().draft,
      k = el.name;
    d[k] =
      k === 'disc'
        ? Math.min(100, Math.max(0, +el.value || 0))
        : k === 'valid'
          ? Math.max(1, +el.value || 30)
          : el.value;
    if (k === 'disc' || k === 'valid') setTimeout(render, 0);
  };
  ACT.bQAdd = () => {
    const d = B().draft,
      it = offers()[0];
    d.lines.push({ item: it.id, name: it.name, unit: it.unit, qty: 1, rate: it.inr });
    render();
  };
  ACT.bQDel = (d) => {
    B().draft.lines.splice(+d.i, 1);
    render();
  };
  ACT.bQCancel = () => {
    B().draft = null;
    go('b2bQuotes');
  };
  function saveQ(submit) {
    const d = B().draft;
    if (!d.lines.every((l) => l.qty > 0 && l.rate > 0))
      return toast('Every line needs a quantity and rate above zero', 'warn');
    const body = {
      opp: d.opp,
      rev: d.rev ? d.rev.id : undefined,
      edit: d.edit || undefined,
      lines: d.lines.map((l) => ({ item: l.item, qty: l.qty, rate: l.rate })),
      disc: d.disc,
      valid: d.valid,
      terms: d.terms,
      notes: d.notes,
      submit,
    };
    send('POST', '/quotes', body, null, (r) => {
      B().draft = null;
      toast(r.id + ' · ' + r.status, 'ok');
      go('b2bQuote', { id: r.id });
    }).catch(() => {});
  }
  ACT.bQSave = () => saveQ(false);
  ACT.bQSubmit = () => saveQ(true);
  const copyOf = (q) => ({
    opp: q.opp,
    acc: q.acc,
    cur: q.cur,
    tax: q.tax,
    lines: q.lines.map((l) => Object.assign({}, l)),
    disc: q.disc,
    valid: q.valid,
    terms: q.terms,
    notes: q.notes,
    rev: null,
  });
  ACT.bQEdit = (d) => {
    const q = quo(d.id);
    B().draft = Object.assign(copyOf(q), { edit: q.id });
    go('b2bQuoteEdit');
  };
  ACT.bQRev = (d) => {
    const q = quo(d.id);
    B().draft = Object.assign(copyOf(q), { rev: { id: q.id, no: q.no, ver: q.ver } });
    go('b2bQuoteEdit');
  };
  ACT.bQStat = (d) => {
    send('POST', '/quotes/' + d.id + '/status', { to: d.to }, d.id + ' marked ' + d.to).catch(() => {});
  };
  function quoteDoc(q) {
    const a = acc(q.acc),
      t = totals(q),
      c = a.contacts[0] || {},
      tx = taxName(a);
    return `<div class="inv"><div class="ih"><div><div class="ico2">LOF</div><b class="in">Lab of Future</b><div>${a.country === 'UAE' ? 'Dubai, United Arab Emirates' : 'India'}</div></div><div class="it2"><div class="ttl">QUOTATION</div><div class="mono"><b>${q.id}</b></div><div>Date: ${fD(q.date)}</div><div>Valid for ${q.valid} days</div></div></div><div class="ib"><div><div class="lab2">To</div><b>${esc(a.name)}</b><div>${esc(a.city)}, ${esc(a.country)}</div><div>Attn: ${esc(c.n || '')}${c.r ? ', ' + esc(c.r) : ''}</div></div><div><div class="lab2">Prepared by</div><b>${esc(who(q.by))}</b>${q.decidedBy ? `<div class="muted xs">Approved by ${esc(who(q.decidedBy))}</div>` : ''}</div></div><table class="it3"><thead><tr><th>#</th><th>Offering</th><th>Unit</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Amount</th></tr></thead><tbody>${q.lines
      .map(
        (l, i) =>
          `<tr><td>${i + 1}</td><td>${esc(l.name)}</td><td>${esc(l.unit)}</td><td class="r">${l.qty}</td><td class="r">${money(l.rate, q.cur)}</td><td class="r">${money(l.qty * l.rate, q.cur)}</td></tr>`,
      )
      .join(
        '',
      )}</tbody></table><div class="itot"><div class="words"><div class="lab2">Payment terms</div>${esc(q.terms)}<div class="lab2" style="margin-top:8px">Notes</div>${esc(q.notes || '—')}</div><div class="tt"><div><span>Subtotal</span><b>${money(t.sub, q.cur)}</b></div><div><span>Discount ${q.disc}%</span><b>− ${money(t.d, q.cur)}</b></div><div><span>${tx} ${q.tax}%</span><b>${money(t.tax, q.cur)}</b></div><div class="g"><span>Total</span><b>${money(t.total, q.cur)}</b></div></div></div><div class="ift"><i>Rates are from the B2B rate card. Legal entity, tax registration number and terms to be confirmed before use.</i></div></div>`;
  }
  PAGES.b2bQuote = (rt) => {
    const wait = ready();
    if (wait) return wait;
    const q = quo(rt.id);
    if (!q)
      return (
        ph('Quotation not found', '') +
        card('', emptyBox('This quotation does not exist or is outside your access', ''))
      );
    const E = can('b2b_quotes', 'E'),
      A = can('b2b_quotes', 'A') && (q.by !== S.user || me().role === 'System Administrator'),
      b = (l, to, p) =>
        `<button class="btn ${p ? 'primary' : ''}" data-act="bQStat" data-id="${q.id}" data-to="${to}">${l}</button>`;
    let act = '';
    if (q.status === 'Pending approval')
      act = A
        ? b('Reject', 'Rejected') + b('Approve', 'Approved', 1)
        : '<span class="muted">Waiting for Sales Head approval</span>';
    else if (E) {
      if (q.status === 'Draft')
        act =
          `<button class="btn" data-act="bQEdit" data-id="${q.id}">Edit</button>` +
          (q.disc > B().limit ? b('Submit for approval', 'Pending approval', 1) : b('Approve', 'Approved', 1));
      else if (q.status === 'Approved') act = b('Mark as sent', 'Sent', 1);
      else if (q.status === 'Sent') act = b('Client rejected', 'Rejected') + b('Client accepted', 'Accepted', 1);
      if (['Approved', 'Sent', 'Rejected'].includes(q.status) && can('b2b_quotes', 'C'))
        act = `<button class="btn" data-act="bQRev" data-id="${q.id}">Revise (new version)</button>` + act;
    }
    return (
      `<div class="muted sm" style="margin-bottom:8px"><a ${goA('b2bQuotes')}>Quotations</a> / ${q.id}</div>` +
      ph(
        q.id,
        `<a ${goA('b2bAccount', { id: q.acc })}>${esc(acc(q.acc).name)}</a> · ${bdg(q.status, qK(q.status))}`,
        act +
          `<button class="btn" data-act="bQPrint" data-id="${q.id}">${ic('download')} Print / PDF</button><button class="btn" data-act="bQCopy" data-id="${q.id}">Copy text</button>`,
      ) +
      quoteDoc(q)
    );
  };
  ACT.bQCopy = (d) => {
    const q = quo(d.id),
      t = totals(q),
      txt = ['Quotation ' + q.id + ' – Lab of Future', acc(q.acc).name, '']
        .concat(q.lines.map((l) => l.name + ' | ' + l.qty + ' x ' + money(l.rate, q.cur)))
        .concat(['', 'Discount ' + q.disc + '%', 'Total incl. tax: ' + money(t.total, q.cur), 'Terms: ' + q.terms])
        .join('\n');
    const no = () => toast('Copy is not available here – select the text and copy it manually', 'warn');
    try {
      navigator.clipboard.writeText(txt).then(() => toast('Copied', 'ok'), no);
    } catch (e) {
      no();
    }
  };
  // Print the quotation on its own (browser print → Save as PDF)
  ACT.bQPrint = (d) => {
    const q = quo(d.id),
      css = [...document.querySelectorAll('link[rel=stylesheet],style')].map((n) => n.outerHTML).join('');
    const w = window.open('', '_blank');
    if (!w) return toast('Allow pop-ups to print the quotation', 'warn');
    w.document.write(
      `<!doctype html><html><head><meta charset="utf-8"><title>${esc(q.id)}</title>${css}<style>body{background:#fff;padding:24px}</style></head><body>${quoteDoc(q)}</body></html>`,
    );
    w.document.close();
    setTimeout(() => {
      try {
        w.focus();
        w.print();
      } catch (e) {}
    }, 400);
  };

  /* ---------- setup ---------- */
  PAGES.b2bSetup = () => {
    const wait = ready();
    if (wait) return wait;
    const E = can('b2b_setup', 'E'),
      num = (k, i, v) =>
        E
          ? `<input class="fi" type="number" min="0" data-change="bSet" data-k="${k}" data-i="${i}" id="s_${k}${i}" value="${v}" style="width:110px;text-align:right" aria-label="${k}">`
          : v,
      txtIn = (k, i, v, w) =>
        E
          ? `<input class="fi" data-change="bSet" data-k="${k}" data-i="${i}" id="s_${k}${i}" value="${esc(v)}" style="width:${w}px" maxlength="${k === 'name' ? 80 : 40}" aria-label="${k}">`
          : esc(v);
    return (
      ph(
        'B2B stages, categories & offerings',
        E ? 'Changes are saved immediately. Rates are in INR.' : 'View only',
        E ? `<button class="btn primary" data-act="bOfferNew">${ic('plus')} Add offering</button>` : '',
      ) +
      `<div class="grid g2">${card(
        'Pipeline stages',
        table(
          'b2bSt',
          [
            { h: 'Stage', f: (s) => esc(s.n) },
            {
              h: 'Probability %',
              f: (s) => (['Won', 'Lost'].includes(s.n) ? s.p : num('p', B().stages.indexOf(s), s.p)),
              r: 1,
            },
            { h: 'Required to enter', f: (s) => esc(s.gate) },
          ],
          B().stages,
          { all: 1, flt: 0 },
        ),
        { np: 1 },
      )}
  ${card(
    'Lead categories and segments',
    `<div class="sec" style="margin-top:0">Category (priority)</div>${dl([
      ['Strategic', 'Multi-year or multi-branch potential; management involved'],
      ['Key', 'Large single institution with budget this year'],
      ['Standard', 'One-off workshop or single programme'],
      ['Nurture', 'No budget or timeline yet'],
    ])}<div class="sec">Segment (organisation type)</div><div class="chips">${L('SEGMENTS')
      .map((s) => `<span class="chip">${esc(s)}</span>`)
      .join('')}</div>`,
  )}
  ${card('Quotation rules', `<div class="row">Discount above ${num('limit', 0, B().limit)} % needs Sales Head approval. VAT ${(B().cfg.tax || {}).UAE}% (UAE) · GST ${(B().cfg.tax || {}).India}% (India).</div>`)}</div><div style="margin-top:14px">${card(
    'Offerings & rate card (INR)',
    table(
      'b2bRc',
      [
        { h: 'Offering', f: (i) => txtIn('name', B().items.indexOf(i), i.name, 320) },
        { h: 'Unit', f: (i) => txtIn('unit', B().items.indexOf(i), i.unit, 180) },
        { h: 'Rate (₹)', f: (i) => num('inr', B().items.indexOf(i), i.inr), r: 1 },
        {
          h: 'Active',
          f: (i) =>
            E
              ? `<label class="row sm"><input type="checkbox" data-change="bOfferOn" data-id="${esc(i.id)}"${i.active !== false ? ' checked' : ''} aria-label="Active – ${esc(i.name)}"> ${i.active !== false ? 'Yes' : 'No'}</label>`
              : i.active !== false
                ? bdg('Active', 'ok')
                : bdg('Off', 'neutral'),
        },
      ],
      B().items,
      { all: 1, flt: 0, et: 'No offerings yet' },
    ),
    { np: 1 },
  )}</div><div class="grid g2" style="margin-top:14px">${card(
    'B2B team and reporting line',
    table(
      'b2bTm',
      [
        { h: 'Name', f: (s) => `<b>${esc(s.name)}</b>` },
        { h: 'Role', f: (s) => esc(s.role) },
        {
          h: 'Reports to',
          f: (s) =>
            s.role === EXEC
              ? esc(
                  heads()
                    .map((h) => h.name)
                    .join(', ') || '—',
                )
              : 'Management',
        },
        {
          h: 'Yearly target (INR)',
          f: (s) =>
            s.role === EXEC
              ? E
                ? `<input class="fi" type="number" min="0" data-change="bTgt" data-id="${s.id}" id="tg_${s.id}" value="${s.target || ''}" style="width:130px;text-align:right" aria-label="Target ${esc(s.name)}">`
                : s.target
                  ? short(s.target)
                  : '—'
              : '—',
          r: 1,
        },
      ],
      B().team,
      {
        all: 1,
        flt: 0,
        et: 'No B2B staff yet',
        ed: 'Add staff with the role B2B Sales Head or B2B Sales Executive in Settings → Staff & Users.',
      },
    ),
    { np: 1 },
  )}${card(
    'Access by role',
    table(
      'b2bAx',
      [
        { h: 'Role', f: (r) => `<b>${r[0]}</b>` },
        { h: 'B2C', f: (r) => r[1] },
        { h: 'B2B records', f: (r) => r[2] },
        { h: 'Quotations', f: (r) => r[3] },
      ],
      [
        ['B2B Sales Executive', 'None', 'Own accounts: view, add, edit', 'Create and send own'],
        ['B2B Sales Head', 'None', 'Whole team: view, edit, reassign', 'Create and approve'],
        ['Management', 'View', 'View all', 'View and approve'],
        ['Admissions, Centre Admin, Counsellor, Reception', 'As today', 'None', 'None'],
        ['System Administrator', 'Full', 'Full', 'Full'],
      ],
      { all: 1, flt: 0 },
    ),
    { np: 1 },
  )}</div><p class="muted xs">The rights can be changed in Settings → Roles & Permissions (B2B accounts & pipeline, B2B quotations, B2B setup).</p>`
    );
  };
  CHG.bSet = (el) => {
    const k = el.dataset.k,
      i = +el.dataset.i,
      v = k === 'name' || k === 'unit' ? el.value.trim() : Math.max(0, +el.value || 0);
    const body =
      k === 'p'
        ? { stages: [{ n: B().stages[i].n, p: Math.min(100, v) }] }
        : k === 'limit'
          ? { limit: v }
          : { items: [{ id: B().items[i].id, [k]: v }] };
    send('PUT', '/setup', body, 'Saved').catch(() => {});
  };
  CHG.bOfferOn = (el) => {
    send('PUT', '/setup', { items: [{ id: el.dataset.id, active: el.checked }] }, el.checked ? 'Offering switched on' : 'Offering switched off').catch(() => {});
  };
  ACT.bOfferNew = () => openModal('bOffer', {});
  MODALS.bOffer = () => ({
    title: 'Add offering',
    form: 'bOffer',
    ok: 'Add',
    body: `<div class="fgrid">${F('Offering', 'name', { req: 1, full: 1 })}${F('Unit (e.g. student / term, day, event)', 'unit', { req: 1 })}${F('Rate (₹)', 'inr', { t: 'number', min: 0, req: 1 })}</div><p class="muted xs">The new offering can be chosen at once for opportunities and quotation lines. Switch it off in the list to stop offering it – quotations that already have it stay as they are.</p>`,
  });
  SUB.bOffer = (d, f) => {
    if (!need(f, d, ['name', 'unit', 'inr'])) return;
    send('PUT', '/setup', { items: [{ name: d.name, unit: d.unit, inr: +d.inr }] }, 'Offering added', () => closeModal()).catch(() => {});
  };
  CHG.bTgt = (el) => {
    send('PUT', '/setup', { targets: { [el.dataset.id]: Math.max(0, +el.value || 0) } }, 'Target saved').catch(
      () => {},
    );
  };
})();
