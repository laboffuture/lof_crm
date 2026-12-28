/* Helpdesk: staff tickets, the report over them and the helpdesk settings. */
// Which tickets arrive here is decided by the server (/api/v1/helpdesk): Management and System Administrator all, branch
// roles their branches, a counsellor the own ones. The report is worked out from exactly those tickets. They live in HD
// and are not part of the records that are synchronised in the background.
ICONS.ticket =
  'M3 9V6a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v3a3 3 0 0 0 0 6v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a3 3 0 0 0 0-6z M13 5v14';
RES_LABEL.helpdesk = 'Helpdesk (E: handle tickets · D: settings)';
(function () {
  const tabs = [
    ['hdReport', 'Report', 'chart', 'helpdesk'],
    ['hdTickets', 'Tickets', 'list', 'helpdesk'],
    ['hdRaise', 'Raise a ticket', 'plus', 'helpdesk', 'C'],
    ['hdSettings', 'Settings', 'gear', 'helpdesk', 'D'],
  ];
  const at = GROUPS.findIndex((g) => g.id === 'rep');
  GROUPS.splice(at, 0, { id: 'hd', label: 'Helpdesk', icon: 'ticket', tabs });
  NAV.splice(at, 0, ['Helpdesk', tabs]);
})();
Object.assign(ACCESS, {
  hdReport: ['helpdesk', 'V'],
  hdTickets: ['helpdesk', 'V'],
  hdRaise: ['helpdesk', 'C'],
  hdSettings: ['helpdesk', 'D'],
});

const HD_PAGES = ['hdReport', 'hdTickets', 'hdRaise', 'hdSettings'];
const HD_FRESH_MS = 20_000;
const HD_DAY = 864e5;
const hdDraft = () => ({
  cat: '',
  sub: '',
  branch: '',
  area: '',
  impact: 'slow',
  title: '',
  desc: '',
  asset: '',
  key: '',
});
const newHd = (user) => ({
  user,
  data: null,
  at: 0,
  loading: false,
  error: '',
  f: { quick: 'open', q: '', branch: '', cat: '', status: '' },
  rep: { days: 30, branch: '', cat: '', table: {} },
  draft: hdDraft(),
  pick: [], // evidence files chosen on the raise form (File objects)
  sim: { key: '', data: null },
  busy: false,
  cur: null, // the open ticket: { id, t, assignees, mode, text, error }
  opened: null, // the visit (route) whose linked ticket was opened already
});
let HD = newHd('');
/** The module state belongs to the signed-in user: nothing is carried over to the next one. */
function hdState() {
  if (HD.user !== S.user) HD = newHd(S.user);
  return HD;
}
function hdLoad(force) {
  const st = hdState();
  if (!force && (st.loading || Date.now() - st.at < HD_FRESH_MS)) return Promise.resolve();
  st.loading = true;
  const show = force || !st.data;
  return req('GET', '/helpdesk')
    .then((d) => {
      st.data = d;
      st.error = '';
    })
    .catch((e) => {
      st.error = e.message;
    })
    .finally(() => {
      st.loading = false;
      st.at = Date.now();
      if (HD !== st || !S || !HD_PAGES.includes(S.route.page)) return;
      if (show) render();
      else safeRender();
    });
}
/** The page while there is nothing to show yet; '' when the data is there. */
function hdGate(title) {
  hdLoad();
  if (HD.data) return '';
  return (
    ph(title, '') + card('', HD.error ? emptyBox('Could not load the helpdesk', HD.error) : emptyBox('Loading…', ''))
  );
}

/* ---------- shared ---------- */
const HD_OPEN = ['New', 'Assigned', 'In progress', 'On hold', 'Reopened'];
const HD_STATUS = [...HD_OPEN, 'Resolved', 'Closed', 'Cancelled'];
const HD_ST_KIND = {
  New: 'info',
  Assigned: 'info',
  'In progress': 'warn',
  Resolved: 'ok',
  Closed: 'ok',
  Reopened: 'crit',
};
const hdOpen = (t) => HD_OPEN.includes(t.status);
const hdSt = (s) => bdg(s, HD_ST_KIND[s] || '');
const hdPr = (p) => bdg(p, { Critical: 'crit', High: 'warn', Medium: 'info' }[p] || '');
const hdCat = (k) => HD.data.cats[k] || { name: k, team: '', subs: [] };
function hdDur(ms) {
  const m = Math.round(ms / 6e4);
  if (m < 60) return m + ' min';
  if (m < 2880) return Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
  const h = Math.round(m / 60);
  return Math.floor(h / 24) + ' d' + (h % 24 ? ' ' + (h % 24) + ' h' : '');
}
/** Same deadline as the server (src/domain/helpdesk.ts): time on hold does not count. */
const hdDue = (t) =>
  Date.parse(t.at) +
  HD.data.sla[t.prio] * 36e5 +
  (t.held || 0) +
  (t.status === 'On hold' && t.holdAt ? Date.now() - Date.parse(t.holdAt) : 0);
const hdMet = (t) => Date.parse(t.resolvedAt) <= hdDue(t);
const hdLate = (t) => hdOpen(t) && t.status !== 'On hold' && hdDue(t) < Date.now();
function hdSla(t) {
  if (t.status === 'Cancelled') return '<span class="faint">—</span>';
  if (!hdOpen(t)) return hdMet(t) ? bdg('Met', 'ok') : bdg('Missed', 'crit');
  if (t.status === 'On hold') return bdg('Paused', '');
  const left = hdDue(t) - Date.now();
  if (left < 0) return bdg('Overdue ' + hdDur(-left), 'crit');
  return bdg(hdDur(left) + ' left', left < HD.data.sla[t.prio] * 36e5 * 0.25 ? 'warn' : 'ok');
}
const hdSel = (chg, name, cur, blank, list) =>
  `<select data-change="${chg}" name="${name}" aria-label="${esc(blank)}"><option value="">${esc(blank)}</option>${list.map(([v, l]) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
const hdCatList = () => Object.entries(HD.data.cats).map(([k, c]) => [k, c.name]);
/** Branches in view: the open ones of the own access, and any other branch a visible ticket belongs to. */
const hdBranches = () => {
  const used = new Set(HD.data.tickets.map((t) => t.branch));
  return S.branches
    .filter((b) => used.has(b.id) || (inScope(b.id) && !b.archived && b.status !== 'Closed'))
    .map((b) => [b.id, b.name]);
};
const hdScope = () =>
  ({ all: 'All branches', branch: 'Your branches', own: 'Tickets you raised or work on' })[HD.data.view] +
  (HD.data.teams.length && HD.data.view !== 'all' ? ' · plus your support team: ' + HD.data.teams.join(', ') : '');

/* ---------- report ---------- */
function hdReportData() {
  const { days, branch, cat } = HD.rep,
    end = Date.now(),
    start = end - days * HD_DAY,
    before = start - days * HD_DAY;
  const list = HD.data.tickets.filter((t) => (!branch || t.branch === branch) && (!cat || t.cat === cat));
  const within = (iso, a, b) => !!iso && Date.parse(iso) >= a && Date.parse(iso) < b;
  const done = (t) => ['Resolved', 'Closed'].includes(t.status);
  const sum = (a, b, arr = list) => {
    const raised = arr.filter((t) => within(t.at, a, b)),
      solved = arr.filter((t) => done(t) && within(t.resolvedAt, a, b)),
      n = solved.length;
    return {
      raised,
      solved,
      avg: n ? solved.reduce((s, t) => s + Date.parse(t.resolvedAt) - Date.parse(t.at), 0) / n : null,
      sla: n ? Math.round((100 * solved.filter(hdMet).length) / n) : null,
      reopened: n ? Math.round((100 * solved.filter((t) => t.reopens).length) / n) : null,
      open: arr.filter(hdOpen),
      late: arr.filter(hdLate),
    };
  };
  const count = (arr, f) => {
    const m = new Map();
    arr.forEach((t) => m.set(f(t), (m.get(f(t)) || 0) + 1));
    return [...m].sort((x, y) => y[1] - x[1]);
  };
  const now = sum(start, end + 1),
    prev = sum(before, start);
  const size = { 7: 1, 30: 2, 90: 7 }[days],
    trend = [];
  for (let a = end; a > start; a -= size * HD_DAY) {
    const from = Math.max(start, a - size * HD_DAY),
      hi = a === end ? end + 1 : a;
    trend.unshift({
      l: fD(new Date(from).toISOString()).slice(0, 6),
      raised: list.filter((t) => within(t.at, from, hi)).length,
      solved: list.filter((t) => done(t) && within(t.resolvedAt, from, hi)).length,
    });
  }
  const brs = hdBranches().filter((b) => !branch || b[0] === branch);
  const groups = new Map();
  now.raised
    .filter((t) => !t.problem && t.status !== 'Cancelled')
    .forEach((t) => {
      const k = [t.branch, t.area, t.cat, t.sub].join('|');
      groups.set(k, [...(groups.get(k) || []), t]);
    });
  return {
    now,
    prev,
    trend,
    cats: count(now.raised, (t) => hdCat(t.cat).name),
    branches: brs.map(([id, name]) => ({
      name,
      ...sum(
        start,
        end + 1,
        list.filter((t) => t.branch === id),
      ),
    })),
    heat: Object.entries(HD.data.cats)
      .filter(([k]) => !cat || k === cat)
      .map(([k, c]) => ({
        name: c.name,
        cells: brs.map(([id]) => now.raised.filter((t) => t.cat === k && t.branch === id).length),
      })),
    brs,
    places: count(now.raised, (t) => branchName(t.branch) + ' › ' + t.area).slice(0, 8),
    ages: [
      ['0–1 day', 0, 1],
      ['2–3 days', 1, 3],
      ['4–7 days', 3, 7],
      ['8–14 days', 7, 14],
      ['15+ days', 14, Infinity],
    ].map(([l, lo, hi]) => [
      l,
      now.open.filter((t) => {
        const d = (end - Date.parse(t.at)) / HD_DAY;
        return d >= lo && d < hi;
      }).length,
    ]),
    roots: count(now.solved, (t) => t.root || 'Not recorded').slice(0, 8),
    repeats: [...groups.values()]
      .filter((a) => a.length >= 3)
      .sort((a, b) => b.length - a.length)
      .slice(0, 8)
      .map((a) => {
        const t = a[0];
        return {
          t,
          n: a.length,
          open: a.filter(hdOpen).length,
          last: a.reduce((m, x) => (x.at > m ? x.at : m), ''),
          root: (count(
            a.filter((x) => x.root),
            (x) => x.root,
          )[0] || ['Not yet known'])[0],
          problem: list.find(
            (x) => x.problem && hdOpen(x) && ['branch', 'area', 'cat', 'sub'].every((k) => x[k] === t[k]),
          ),
        };
      }),
  };
}
const hdPct = (v) => (v == null ? '—' : v + '%');
const hdAvg = (v) => (v == null ? '—' : hdDur(v));
function hdTrend(rows) {
  const W = 640,
    Hh = 210,
    L = 34,
    B = 26,
    top = 10,
    iw = W - L - 26,
    ih = Hh - top - B;
  const most = Math.max(4, ...rows.flatMap((r) => [r.raised, r.solved])),
    mx = Math.ceil(most / 4) * 4;
  const x = (i) => L + (rows.length < 2 ? iw / 2 : (i * iw) / (rows.length - 1)),
    y = (v) => top + ih - (v / mx) * ih;
  const step = Math.ceil(rows.length / 8);
  const lineOf = (k, c) =>
    `<polyline fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" points="${rows.map((r, i) => x(i).toFixed(1) + ',' + y(r[k]).toFixed(1)).join(' ')}"/>` +
    rows.map((r, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(r[k]).toFixed(1)}" r="2.6" fill="${c}"/>`).join('');
  return `<div class="legend"><span><i style="background:var(--c1)"></i>Raised</span><span><i style="background:var(--c2)"></i>Resolved</span></div><svg viewBox="0 0 ${W} ${Hh}" width="100%" role="img" aria-label="Tickets raised and resolved">${[0, 1, 2, 3, 4].map((n) => `<line x1="${L}" x2="${W - 26}" y1="${y((mx / 4) * n)}" y2="${y((mx / 4) * n)}" stroke="var(--line2)"/><text x="${L - 6}" y="${y((mx / 4) * n) + 3}" text-anchor="end" font-size="10" fill="var(--muted)">${(mx / 4) * n}</text>`).join('')}${rows.map((r, i) => (i % step ? '' : `<text x="${x(i)}" y="${Hh - 8}" text-anchor="middle" font-size="10" fill="var(--muted)">${r.l}</text>`)).join('')}${lineOf('raised', 'var(--c1)')}${lineOf('solved', 'var(--c2)')}${rows.map((r, i) => `<rect x="${x(i) - iw / rows.length / 2}" y="${top}" width="${iw / rows.length}" height="${ih}" fill="transparent"><title>From ${r.l}: ${r.raised} raised, ${r.solved} resolved</title></rect>`).join('')}</svg>`;
}
const hdTbl = (head, rows) =>
  `<div class="tbl-wrap"><table class="tbl"><thead><tr>${head.map((h, i) => `<th class="${i ? 'r' : ''}">${h}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td class="${i ? 'r num' : ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
/** A chart that can also be read as a table. */
function hdChart(id, title, sub, chart, head, rows) {
  const asTable = HD.rep.table[id];
  return card(
    title + ` <span class="muted xs">${sub}</span>`,
    !rows.length
      ? emptyBox('No data for this selection', '')
      : asTable
        ? hdTbl(
            head,
            rows.map((r) => r.map(esc)),
          )
        : chart,
    { act: `<button class="btn sm" data-act="hdTable" data-k="${id}">${asTable ? 'Chart' : 'Table'}</button>` },
  );
}
function hdReportPage() {
  const gate = hdGate('Helpdesk report');
  if (gate) return gate;
  const r = HD.rep,
    d = hdReportData(),
    { now, prev } = d,
    brs = hdBranches();
  const vs = (a, b, f = (n) => n) =>
    a == null || b == null || (!a && !b)
      ? 'No earlier figures to compare'
      : (a > b ? '▲ ' : a < b ? '▼ ' : '● ') + f(Math.abs(a - b)) + ' vs previous ' + r.days + ' days';
  const list = (quick) => `data-act="hdList" data-quick="${quick}"`;
  const kpis = [
    kpi('Tickets raised', now.raised.length, vs(now.raised.length, prev.raised.length), list('all')),
    kpi(
      'Open now',
      now.open.length,
      now.late.length + ' past the deadline',
      list('open'),
      now.late.length ? 'crit' : '',
    ),
    kpi('Resolved', now.solved.length, vs(now.solved.length, prev.solved.length), list('done')),
    kpi('Average time to resolve', hdAvg(now.avg), vs(now.avg, prev.avg, hdDur), list('done')),
    kpi(
      'Resolved within SLA',
      hdPct(now.sla),
      vs(now.sla, prev.sla, (n) => n + ' points'),
      list('done'),
    ),
    kpi('Reopen rate', hdPct(now.reopened), 'Of the resolved tickets', list('done')),
  ];
  const row = (name, b) => [
    name,
    b.raised.length,
    b.open.length,
    b.late.length ? `<b style="color:var(--crit)">${b.late.length}</b>` : 0,
    b.solved.length,
    hdAvg(b.avg),
    hdPct(b.sla),
    hdPct(b.reopened),
  ];
  const top = Math.max(1, ...d.heat.flatMap((h) => h.cells));
  const barsOf = (rows) => bars(rows.map(([l, v]) => ({ l, v })));
  return (
    ph(
      'Helpdesk report',
      esc(hdScope()),
      `<button class="btn" data-act="hdCsv">${ic('download')} Download CSV</button>${can('helpdesk', 'C') ? `<button class="btn primary" data-act="go" data-page="hdRaise">${ic('plus')} Raise a ticket</button>` : ''}`,
    ) +
    `<div class="card" style="margin-bottom:14px"><div class="tb"><span class="seg">${[7, 30, 90].map((n) => `<a class="${r.days === n ? 'on' : ''}" tabindex="0" data-act="hdDays" data-n="${n}">${n} days</a>`).join('')}</span>${brs.length > 1 ? hdSel('hdRep', 'branch', r.branch, 'All branches', brs) : ''}${hdSel('hdRep', 'cat', r.cat, 'All categories', hdCatList())}</div></div>` +
    `<div class="kpis">${kpis.join('')}</div><div class="grid g2">` +
    hdChart(
      'trend',
      'Raised and resolved',
      `last ${r.days} days`,
      hdTrend(d.trend),
      ['From', 'Raised', 'Resolved'],
      d.trend.map((t) => [t.l, t.raised, t.solved]),
    ) +
    hdChart('cats', 'By category', 'tickets raised', barsOf(d.cats), ['Category', 'Tickets'], d.cats) +
    '</div><div style="height:14px"></div>' +
    card(
      'Branch-wise report',
      hdTbl(
        ['Branch', 'Raised', 'Open now', 'Overdue', 'Resolved', 'Average time', 'Within SLA', 'Reopened'],
        [
          ...d.branches.map((b) => row(esc(b.name), b)),
          ...(d.branches.length > 1 ? [row('<b>All together</b>', now)] : []),
        ],
      ),
      { np: 1 },
    ) +
    '<div style="height:14px"></div>' +
    card(
      'Category by branch <span class="muted xs">tickets raised, darker means more</span>',
      `<div class="tbl-wrap"><table class="tbl hdheat"><thead><tr><th>Category</th>${d.brs.map((b) => `<th>${esc(b[1])}</th>`).join('')}</tr></thead><tbody>${d.heat.map((h) => `<tr><td>${esc(h.name)}</td>${h.cells.map((v) => `<td style="${v ? `background:color-mix(in srgb,var(--c1) ${Math.round(10 + (75 * v) / top)}%,var(--panel));${v / top > 0.55 ? 'color:#fff' : ''}` : ''}">${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`,
      { np: 1 },
    ) +
    '<div style="height:14px"></div><div class="grid g2">' +
    hdChart('places', 'Location hotspots', 'branch › area', barsOf(d.places), ['Location', 'Tickets'], d.places) +
    hdChart(
      'ages',
      'Age of open tickets',
      'days since raised',
      barsOf(d.ages),
      ['Age', 'Open tickets'],
      now.open.length ? d.ages : [],
    ) +
    '</div><div style="height:14px"></div>' +
    card(
      `Repeat issues <span class="muted xs">same issue, same place, 3 or more times in ${r.days} days</span>`,
      d.repeats.length
        ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Issue</th><th>Location</th><th class="r">Times</th><th class="r">Open</th><th>Last raised</th><th>Main root cause</th><th></th></tr></thead><tbody>${d.repeats
            .map(
              (x) =>
                `<tr><td><b>${esc(x.t.sub)}</b><div class="muted xs">${esc(hdCat(x.t.cat).name)}</div></td><td>${esc(branchName(x.t.branch))}<div class="muted xs">${esc(x.t.area)}</div></td><td class="r num">${x.n}</td><td class="r num">${x.open}</td><td>${rel(x.last)}</td><td>${esc(x.root)}</td><td>${x.problem ? `<button class="btn sm" data-act="hdOpen" data-id="${x.problem.id}">${x.problem.id}</button>` : can('helpdesk', 'E') && HD.data.branches.some((b) => b.id === x.t.branch) ? `<button class="btn sm" data-act="hdProblem" data-id="${x.t.id}" data-n="${x.n}" data-root="${esc(x.root)}"${HD.busy ? ' disabled' : ''}>Raise problem</button>` : ''}</td></tr>`,
            )
            .join('')}</tbody></table></div>`
        : emptyBox('No repeat issues', 'Nothing was raised three times at the same place in this period.'),
      { np: 1 },
    ) +
    '<div style="height:14px"></div>' +
    hdChart(
      'roots',
      'Root causes',
      'tickets resolved in the period',
      barsOf(d.roots),
      ['Root cause', 'Resolved'],
      d.roots,
    )
  );
}
PAGES.hdReport = hdReportPage;
CHG.hdRep = (el) => {
  HD.rep[el.name] = el.value;
  render();
};
Object.assign(ACT, {
  hdDays(d) {
    HD.rep.days = +d.n;
    render();
  },
  hdTable(d) {
    HD.rep.table[d.k] = !HD.rep.table[d.k];
    render();
  },
  hdList(d) {
    Object.assign(HD.f, { quick: d.quick, q: '', status: '', branch: HD.rep.branch, cat: HD.rep.cat });
    go('hdTickets');
  },
  hdCsv() {
    // A leading = + - @ would be run as a formula by a spreadsheet
    const q = (v) =>
      '"' +
      String(v ?? '')
        .replace(/^[=+\-@\t\r]/, "'$&")
        .replace(/"/g, '""') +
      '"';
    const cols = {
      Ticket: (t) => t.id,
      Raised: (t) => fDT(t.at),
      Branch: (t) => branchName(t.branch),
      Area: (t) => t.area,
      Category: (t) => hdCat(t.cat).name,
      'Sub-category': (t) => t.sub,
      Subject: (t) => t.title,
      Priority: (t) => t.prio,
      Status: (t) => t.status,
      'Raised by': (t) => t.byName,
      Assignee: (t) => t.asgName,
      Resolved: (t) => (t.resolvedAt ? fDT(t.resolvedAt) : ''),
      'Within SLA': (t) => (t.resolvedAt ? (hdMet(t) ? 'Yes' : 'No') : ''),
      'Root cause': (t) => t.root,
      'Times reopened': (t) => t.reopens,
    };
    const rows = hdReportData().now.raised.map((t) => Object.values(cols).map((f) => f(t)));
    const csv = [Object.keys(cols), ...rows].map((r) => r.map(q).join(',')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
    a.download = 'helpdesk-' + dayKey(new Date()) + '.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast(rows.length + ' tickets of the last ' + HD.rep.days + ' days downloaded', 'ok');
  },
  hdProblem(d) {
    const t = HD.data.tickets.find((x) => x.id === d.id);
    if (HD.busy || !t) return;
    hdSend({
      problem: true,
      branch: t.branch,
      area: t.area,
      cat: t.cat,
      sub: t.sub,
      title: 'Problem: recurring ' + t.sub + ' at ' + t.area,
      desc: `${d.n} tickets in the last ${HD.rep.days} days for the same issue at this location. Find and fix the cause. Main root cause so far: ${d.root}.`,
      key: crypto.randomUUID(),
    }).catch((e) => toast(e.message, 'err'));
  },
});

/* ---------- tickets ---------- */
const HD_QUICK = {
  all: ['All', () => true],
  open: ['Open', hdOpen],
  unassigned: ['Unassigned', (t) => hdOpen(t) && !t.asg],
  mine: ['Assigned to me', (t) => hdOpen(t) && t.asg === S.user],
  team: ['My team', (t) => hdOpen(t) && HD.data.teams.includes(hdCat(t.cat).team)],
  raised: ['Raised by me', (t) => t.by === S.user],
  late: ['Overdue', hdLate],
  done: ['Resolved or closed', (t) => ['Resolved', 'Closed'].includes(t.status)],
};
PAGES.hdTickets = (rt) => {
  const gate = hdGate('Helpdesk tickets');
  if (gate) return gate;
  if (rt.open && HD.opened !== rt) {
    HD.opened = rt; // from a notification or a link: open it once per visit
    setTimeout(() => ACT.hdOpen({ id: rt.open }));
  }
  const f = HD.f,
    q = f.q.trim().toLowerCase(),
    brs = hdBranches();
  const rows = HD.data.tickets.filter(
    (t) =>
      HD_QUICK[f.quick][1](t) &&
      (!f.branch || t.branch === f.branch) &&
      (!f.cat || t.cat === f.cat) &&
      (!f.status || t.status === f.status) &&
      (!q ||
        [t.id, t.title, branchName(t.branch), t.area, hdCat(t.cat).name, t.sub, t.byName, t.asgName, t.asset]
          .join(' ')
          .toLowerCase()
          .includes(q)),
  );
  // Work lists: unassigned first, then the earliest deadline
  if (!['all', 'raised', 'done'].includes(f.quick)) rows.sort((a, b) => !!a.asg - !!b.asg || hdDue(a) - hdDue(b));
  const quick = Object.keys(HD_QUICK).filter((k) => k !== 'team' || HD.data.teams.length);
  return (
    ph(
      'Helpdesk tickets',
      esc(hdScope()),
      can('helpdesk', 'C')
        ? `<button class="btn primary" data-act="go" data-page="hdRaise">${ic('plus')} Raise a ticket</button>`
        : '',
    ) +
    `<div class="card"><div class="tb"><span class="chips">${quick.map((k) => `<a class="chip${f.quick === k ? ' on' : ''}" tabindex="0" data-act="hdQuick" data-k="${k}">${HD_QUICK[k][0]} ${HD.data.tickets.filter(HD_QUICK[k][1]).length}</a>`).join('')}</span></div><div class="tb"><input type="search" id="hdq" data-input="hdQ" placeholder="Search ticket, subject, place or person" value="${esc(f.q)}" aria-label="Search tickets">${brs.length > 1 ? hdSel('hdF', 'branch', f.branch, 'All branches', brs) : ''}${hdSel('hdF', 'cat', f.cat, 'All categories', hdCatList())}${hdSel(
      'hdF',
      'status',
      f.status,
      'Any status',
      HD_STATUS.map((s) => [s, s]),
    )}</div>${table(
      'hd',
      [
        { h: 'Ticket', f: (t) => `<span class="mono xs">${t.id}</span>`, s: (t) => t.at },
        {
          h: 'Subject',
          f: (t) =>
            `<b>${esc(t.title)}</b><div class="muted xs">${esc(hdCat(t.cat).name)} › ${esc(t.sub)} · ${esc(t.byName)}${t.nf ? ` · ${t.nf} file${t.nf > 1 ? 's' : ''}` : ''}</div>`,
          s: (t) => t.title.toLowerCase(),
        },
        {
          h: 'Location',
          f: (t) => `${esc(branchName(t.branch))}<div class="muted xs">${esc(t.area)}</div>`,
          s: (t) => branchName(t.branch) + t.area,
        },
        { h: 'Priority', f: (t) => hdPr(t.prio), s: (t) => HD.data.prios.indexOf(t.prio) },
        { h: 'Status', nf: 1, f: (t) => hdSt(t.status), s: (t) => HD_STATUS.indexOf(t.status) },
        {
          h: 'Assignee',
          f: (t) => (t.asg ? esc(t.asgName) : '<span class="faint">Unassigned</span>'),
          s: (t) => t.asgName || '',
        },
        { h: 'SLA', nf: 1, f: hdSla, s: hdDue },
        { h: 'Raised', f: (t) => `<span title="${fDT(t.at)}">${rel(t.at)}</span>`, s: (t) => t.at },
      ],
      rows,
      {
        ps: 15,
        q: 0,
        row: (t) => `tabindex="0" data-act="hdOpen" data-id="${t.id}"`,
        et: 'No tickets here',
        ed: 'No tickets match these filters.',
      },
    )}</div><p class="muted xs">Closed tickets are shown for ${HD.data.days} days, open ones always.</p>`
  );
};
const hdFirstPage = () => {
  if (S.tbl.hd) S.tbl.hd.page = 1;
};
CHG.hdF = (el) => {
  HD.f[el.name] = el.value;
  hdFirstPage();
  render();
};
INP.hdQ = (el) => {
  HD.f.q = el.value;
  hdFirstPage();
  render();
};
ACT.hdQuick = (d) => {
  HD.f.quick = d.k;
  HD.f.status = '';
  hdFirstPage();
  render();
};

/* ---------- raise a ticket ---------- */
function hdPlace() {
  const u = HD.draft,
    l = HD.data.branches;
  const b = l.find((x) => x.id === u.branch) || l.find((x) => x.id === me().branch) || l[0];
  if (b) {
    u.branch = b.id;
    if (!b.areas.includes(u.area)) u.area = b.areas[0];
  }
  return b;
}
/** Same rule as the server, which sets the priority. */
function hdPrio(cat, impact) {
  const base = hdCat(cat).prio;
  if (cat === 'saf') return impact === 'block' ? 'Critical' : 'High';
  if (impact === 'block') return base === 'Low' ? 'Medium' : 'High';
  return impact === 'minor' ? 'Low' : base;
}
function hdSimilar() {
  const u = HD.draft,
    st = HD;
  if (!u.cat || !u.branch) return;
  const key = new URLSearchParams({ branch: u.branch, area: u.area, cat: u.cat, sub: u.sub }).toString();
  if (st.sim.key === key) return;
  st.sim = { key, data: null };
  req('GET', '/helpdesk/similar?' + key)
    .catch(() => ({ open: [], recent: 0 })) // only a hint: raising a ticket works without it
    .then((d) => {
      if (HD !== st || st.sim.key !== key) return;
      st.sim.data = d;
      const box = document.getElementById('hdSim');
      if (box) box.innerHTML = hdSimHtml(); // not a full render: the user may be typing
    });
}
function hdSimHtml() {
  const d = HD.sim.data;
  if (!d) return '<p class="muted sm">Checking…</p>';
  return (
    (d.recent >= 3
      ? `<div class="banner">${ic('alert')}<span><b>${d.recent} similar tickets</b> at this location in the last 30 days. Your ticket helps the case for a permanent fix.</span></div>`
      : '') +
    (d.open.length
      ? d.open
          .map(
            (t) =>
              `<div class="hdsim"><div><span class="mono xs">${t.id}</span> ${hdSt(t.status)}</div><div>${esc(t.sub)}</div><div class="muted xs">${esc(t.area)} · raised ${rel(t.at)}</div></div>`,
          )
          .join('') + '<p class="muted xs">If one of these is your issue, it is already being looked at.</p>'
      : '<p class="muted sm">No open tickets for this issue at this branch.</p>')
  );
}
PAGES.hdRaise = () => {
  const gate = hdGate('Raise a ticket');
  if (gate) return gate;
  const b = hdPlace(),
    u = HD.draft;
  if (!b)
    return (
      ph('Raise a ticket', '') + card('', emptyBox('No open branch', 'You have no open branch in your branch access.'))
    );
  hdSimilar();
  const c = u.cat ? hdCat(u.cat) : null;
  const impact = [
    ['block', 'Blocking', 'Classes, students or customers are affected right now'],
    ['slow', 'Slowing me down', 'I can work around it for now'],
    ['minor', 'Minor', 'Cosmetic, or it can wait'],
  ];
  const form = `<form data-submit="hdRaise" novalidate><div class="fgrid">${F('Category', 'cat', { id: 'hd_cat', opts: hdCatList(), blank: 'Select a category', v: u.cat, req: 1, chg: 'hdDraft' })}${F('Sub-category', 'sub', { id: 'hd_sub', opts: c ? c.subs : [], blank: c ? 'Select a sub-category' : 'Choose a category first', v: u.sub, req: 1, dis: !c, chg: 'hdDraft' })}${F('Branch', 'branch', { id: 'hd_branch', opts: HD.data.branches.map((x) => [x.id, x.name]), v: u.branch, req: 1, chg: 'hdDraft' })}${F('Area in the branch', 'area', { id: 'hd_area', opts: b.areas, v: u.area, req: 1, chg: 'hdDraft' })}<div class="f full"><label>How much does this affect your work?</label><div class="hdopts">${impact.map(([k, t, s]) => `<label class="chk hdopt"><input type="radio" name="impact" value="${k}" data-change="hdDraft"${u.impact === k ? ' checked' : ''}> <span><b>${t}</b><br><span class="muted xs">${s}</span></span></label>`).join('')}</div></div>${F('Subject', 'title', { id: 'hd_title', v: u.title, req: 1, full: 1, inp: 'hdText', ph: 'Short summary, e.g. Projector not working in Lab 2' })}${F('What happened', 'desc', { id: 'hd_desc', t: 'textarea', rows: 4, v: u.desc, req: 1, full: 1, inp: 'hdText', ph: 'What did you see, when did it start, what have you tried?' })}${F('Asset or workstation tag', 'asset', { id: 'hd_asset', v: u.asset, inp: 'hdText', ph: 'Optional, e.g. WS-014' })}<div class="f full"><label>Evidence <span class="muted xs">optional · photos, PDF, documents or a short video, up to ${HD_FILE_MB} MB each</span></label>${hdPicker('hdPick', 'Choose files')}${HD.pick.length ? `<div class="hdpicked">${HD.pick.map((f, i) => `<span class="chip on">${esc(f.name)} <span class="muted xs">${hdSize(f.size)}</span> <a tabindex="0" data-act="hdUnpick" data-i="${i}" aria-label="Remove ${esc(f.name)}">×</a></span>`).join('')}</div>` : ''}</div></div><div class="row" style="margin-top:14px"><button class="btn primary" type="submit"${HD.busy ? ' disabled' : ''}>${HD.busy ? 'Saving…' : 'Submit ticket'}</button><button class="btn" type="button" data-act="hdClear">Clear</button></div></form>`;
  const p = c && hdPrio(u.cat, u.impact);
  const side = c
    ? dl([
        ['Goes to', esc(c.team)],
        ['Priority', hdPr(p)],
        ['Target', HD.data.sla[p] + ' hours'],
        ['Location', esc(b.name + ', ' + u.area)],
      ]) +
      (u.cat === 'saf'
        ? '<p class="muted xs">Safety tickets are seen only by you, the person handling it, the Safeguarding team, Management and the System Administrator.</p>'
        : '') +
      `<div class="sec">Already reported?</div><div id="hdSim">${hdSimHtml()}</div>`
    : '<p class="muted sm">Choose a category and the ticket goes to the right team. You will see the target time here, and open tickets for the same issue.</p>';
  return (
    ph('Raise a ticket', 'For IT, LMS, lab, stock, facilities, finance, HR and safety issues') +
    `<div class="hdraise">${card('', form)}${card('Routing', side)}</div>`
  );
};
CHG.hdDraft = (el) => {
  const u = HD.draft;
  u[el.name] = el.value;
  u.key = '';
  if (el.name === 'cat') u.sub = '';
  render();
};
INP.hdText = (el) => {
  HD.draft[el.name] = el.value;
  HD.draft.key = '';
};
ACT.hdClear = () => {
  HD.draft = hdDraft();
  HD.pick = [];
  render();
};
/* ---------- evidence files ---------- */
const HD_FILE_MB = 10;
const HD_ACCEPT = '.jpg,.jpeg,.png,.webp,.gif,.heic,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.mp4,.mov';
const hdSize = (n) =>
  n < 1024 * 1024 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / 1024 / 1024).toFixed(1) + ' MB';
const hdPicker = (chg, label) =>
  `<label class="btn sm hdpick">${ic('file')} ${label}<input type="file" multiple accept="${HD_ACCEPT}" data-change="${chg}" aria-label="${esc(label)}"></label>`;
/** Files the browser can check before sending: the type by its extension, and the size. */
function hdCheckFiles(list) {
  const ok = [];
  for (const f of list) {
    const ext = (f.name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
    if (!HD_ACCEPT.split(',').includes('.' + ext)) toast(f.name + ': this kind of file cannot be attached', 'err');
    else if (f.size > HD_FILE_MB * 1024 * 1024) toast(f.name + ': larger than ' + HD_FILE_MB + ' MB', 'err');
    else if (!f.size) toast(f.name + ': the file is empty', 'err');
    else ok.push(f);
  }
  return ok;
}
const hdFileUrl = (tid, fid) =>
  API + '/helpdesk/tickets/' + encodeURIComponent(tid) + '/files/' + encodeURIComponent(fid);
/** One file as the request body; its name in a header. */
function hdUpload(tid, file, step) {
  return fetch(API + '/helpdesk/tickets/' + encodeURIComponent(tid) + '/files', {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-lof-csrf': '1',
      'x-file-name': encodeURIComponent(file.name),
      ...(step ? { 'x-file-for': encodeURIComponent(step) } : {}),
    },
    credentials: 'same-origin',
    body: file,
  }).then(async (r) => {
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error((j && j.error) || 'Upload failed (' + r.status + ')');
    return j.file;
  });
}
/** Sends the files one after the other; says which did not arrive. */
async function hdUploadAll(tid, files, step) {
  let sent = 0;
  for (const f of files) {
    try {
      await hdUpload(tid, f, step);
      sent++;
    } catch (e) {
      toast(f.name + ': ' + e.message, 'err');
    }
  }
  return sent;
}
CHG.hdPick = (el) => {
  HD.pick = [...HD.pick, ...hdCheckFiles([...el.files])].slice(0, 20);
  render();
};
ACT.hdUnpick = (d) => {
  HD.pick.splice(+d.i, 1);
  render();
};
/** Sends a new ticket. The same key again (a second click, a lost answer) never makes a second ticket. */
function hdSend(body) {
  const st = HD;
  st.busy = true;
  return req('POST', '/helpdesk/tickets', body)
    .then(async (r) => {
      // Evidence chosen on the form follows the ticket
      const files = body.problem ? [] : st.pick;
      if (files.length) {
        const sent = await hdUploadAll(r.ticket.id, files);
        if (sent)
          toast(
            sent + ' of ' + files.length + ' files attached to ' + r.ticket.id,
            sent === files.length ? 'ok' : 'err',
          );
      }
      st.busy = false;
      if (HD !== st || !S) return;
      if (!body.problem) {
        st.draft = hdDraft();
        st.pick = [];
      }
      st.sim = { key: '', data: null };
      Object.assign(st.f, { quick: 'raised', q: '', status: '', branch: '', cat: '' });
      toast(r.ticket.id + ' raised for ' + hdCat(r.ticket.cat).team, 'ok');
      await hdLoad(true);
      go('hdTickets', { open: r.ticket.id });
    })
    .finally(() => {
      st.busy = false;
    });
}
SUB.hdRaise = (d, f) => {
  if (HD.busy || !need(f, d, ['cat', 'sub', 'area', 'title', 'desc'])) return;
  const u = HD.draft;
  u.key = u.key || crypto.randomUUID();
  const btn = f.querySelector('button[type=submit]');
  btn.disabled = true;
  hdSend({ ...u }).catch((e) => {
    btn.disabled = false;
    const field = e.body?.details?.field;
    if (field && f.querySelector(`[data-f="${field}"]`)) setErr(f, field, e.message);
    else
      toast(e.status ? e.message : 'No answer from the server. Press Submit again – it is never raised twice.', 'err');
  });
};

/* ---------- one ticket ---------- */
function hdShow(r) {
  HD.cur = { id: r.ticket.id, t: r.ticket, assignees: r.assignees, mode: '', text: '', error: '' };
}
ACT.hdOpen = (d) => {
  const st = HD;
  st.cur = { id: d.id, t: null, assignees: [], mode: '', text: '', error: '' };
  openModal('hdTicket', { noFocus: true });
  req('GET', '/helpdesk/tickets/' + encodeURIComponent(d.id))
    .then((r) => {
      if (st.cur?.id === d.id) hdShow(r);
    })
    .catch((e) => {
      if (st.cur?.id === d.id) st.cur.error = e.message;
    })
    .finally(() => {
      if (HD === st && S && S.modal?.t === 'hdTicket') render();
    });
};
MODALS.hdTicket = () => {
  const c = HD.cur || {},
    t = c.t;
  if (!t)
    return {
      title: c.id || 'Ticket',
      size: 'lg',
      body: c.error ? emptyBox('Could not open the ticket', c.error) : emptyBox('Loading…', ''),
      foot: '<button class="btn" data-act="closeModal">Close</button>',
    };
  const own = t.by === S.user,
    live = hdOpen(t);
  const path = ['New', 'Assigned', 'In progress', 'Resolved', 'Closed'],
    at = ['On hold', 'Reopened'].includes(t.status) ? 2 : path.indexOf(t.status);
  const steps =
    t.status === 'Cancelled'
      ? ''
      : `<div class="hdsteps">${path.map((s, i) => `<div class="${i < at ? 'done' : i === at ? 'cur' : ''}">${s}</div>`).join('')}</div>`;
  const b = (label, act, cls, attrs) =>
    `<button class="btn ${cls || ''}" data-act="${act}" ${attrs || ''}>${label}</button>`;
  const run = (label, what, cls) => b(label, 'hdDo', cls, `data-do="${what}"`);
  const mode = (label, what, cls) => b(label, 'hdMode', cls, `data-m="${what}"`);
  const acts = [];
  if (t.mine && live) {
    if (!t.asg || (t.status === 'Assigned' && t.asg !== S.user))
      acts.push(run('Assign to me', 'assignMe', t.asg ? '' : 'primary'));
    if (['Assigned', 'Reopened', 'On hold'].includes(t.status))
      acts.push(run(t.status === 'On hold' ? 'Resume work' : 'Start work', 'start', 'primary'));
    if (t.status === 'In progress') acts.push(mode('Resolve', 'resolve', 'primary'));
    if (['Assigned', 'In progress', 'Reopened'].includes(t.status)) acts.push(mode('Put on hold', 'hold'));
    acts.push(mode(t.asg ? 'Reassign' : 'Assign to…', 'reassign'), mode('Change category', 'recat'));
  }
  if ((own || t.mine) && t.status === 'Resolved')
    acts.push(
      mode(own ? 'Confirm fixed and close' : 'Close ticket', 'close', 'primary'),
      mode('Not fixed, reopen', 'reopen'),
    );
  if (live && (t.mine || (own && t.status === 'New'))) acts.push(mode('Cancel ticket', 'cancel', 'danger'));
  const sub = {
    resolve: () =>
      `<div class="fgrid">${F('Root cause', 'root', { id: 'hd_root', opts: HD.data.roots, blank: 'Select', req: 1, full: 1, help: 'Used in the repeat-issue report.' })}${F('What was done', 'note', { id: 'hd_note', t: 'textarea', req: 1, full: 1, ph: 'Fix applied, parts replaced, advice given' })}</div>`,
    hold: () =>
      F('Reason', 'reason', {
        id: 'hd_reason',
        opts: HD.data.holds,
        help: 'The SLA clock stops while a ticket is on hold.',
      }),
    reopen: () => F('What is still wrong?', 'text', { id: 'hd_text', t: 'textarea', req: 1 }),
    cancel: () => '<p class="sm">Cancel this ticket? It cannot be opened again.</p>',
    close: () =>
      `<p class="sm">${own ? 'Confirm the problem is fixed and close the ticket.' : 'Close this ticket.'} Add evidence if it helps, e.g. a photo of the working equipment.</p>`,
    reassign: () =>
      `<div class="fgrid">${F('Give the ticket to', 'to', {
        id: 'hd_to',
        opts: c.assignees
          .filter((a) => a.id !== t.asg)
          .map((a) => [a.id, a.name + (a.team ? ' · ' + hdCat(t.cat).team : a.role ? ' · ' + a.role : '')]),
        blank: 'Select a person',
        req: 1,
        full: 1,
        help: 'Members of ' + esc(hdCat(t.cat).team) + ' first, then others allowed to handle this ticket.',
      })}${F('Reason or handover note', 'note', { id: 'hd_why', full: 1, ph: 'Optional, e.g. needs a purchase approval' })}</div>`,
    recat: () => {
      const rc = c.rc,
        rcCat = rc.cat ? hdCat(rc.cat) : null;
      return `<div class="fgrid">${F('New category', 'cat', { id: 'hd_rccat', opts: hdCatList(), v: rc.cat, req: 1, chg: 'hdRc' })}${F('New sub-category', 'sub', { id: 'hd_rcsub', opts: rcCat ? rcCat.subs : [], blank: 'Select a sub-category', v: rc.sub, req: 1, chg: 'hdRc' })}${F('Why does the category change?', 'reason', { id: 'hd_rcwhy', t: 'textarea', rows: 2, v: rc.why, req: 1, full: 1, inp: 'hdRcWhy', help: 'The requester is told the new category and this reason.' + (rcCat && rcCat.team !== hdCat(t.cat).team ? ' The ticket moves to ' + esc(rcCat.team) + '.' : '') })}</div>`;
    },
  }[c.mode];
  const okText = {
    resolve: 'Mark resolved',
    hold: 'Put on hold',
    reopen: 'Reopen ticket',
    cancel: 'Yes, cancel it',
    reassign: t.asg ? 'Reassign' : 'Assign',
    recat: 'Change category',
    close: own ? 'Confirm and close' : 'Close ticket',
  }[c.mode];
  // Evidence that goes with this step (every step except cancelling)
  const stepEv = () =>
    `<div class="f full" style="margin-top:10px"><label>Evidence <span class="muted xs">optional · goes with this step</span></label>${hdPicker('hdEvPick', 'Choose files')}${
      (c.ev || []).length
        ? `<div class="hdpicked">${c.ev.map((f, i) => `<span class="chip on">${esc(f.name)} <span class="muted xs">${hdSize(f.size)}</span> <a tabindex="0" data-act="hdEvUnpick" data-i="${i}" aria-label="Remove ${esc(f.name)}">×</a></span>`).join('')}</div>`
        : ''
    }</div>`;
  const files = t.files || [],
    addFiles = (own || t.mine) && (live || t.status === 'Resolved');
  const fileOf = (id) => files.find((f) => f.id === id);
  const fileLink = (f, inner) =>
    `<a href="${hdFileUrl(t.id, f.id)}" target="_blank" rel="noopener" title="${esc(f.name)}">${inner}</a>`;
  const evidence =
    `<div class="sec">Evidence${files.length ? ' (' + files.length + ')' : ''}</div>` +
    (files.length
      ? `<div class="hdfiles">${files
          .map(
            (f) =>
              `<div class="hdfile">${fileLink(f, /^image\/(jpeg|png|webp|gif)$/.test(f.type) ? `<img src="${hdFileUrl(t.id, f.id)}" alt="" loading="lazy">` : `<span class="hdfic">${ic('file')}<b>${esc((f.name.split('.').pop() || '').toUpperCase())}</b></span>`)}<div>${fileLink(f, esc(f.name))}<div class="muted xs">${hdSize(f.size)} · ${esc(f.byName)} · ${rel(f.at)}</div></div></div>`,
          )
          .join('')}</div>`
      : `<p class="muted sm">No files yet.</p>`) +
    (addFiles
      ? `<div class="row">${hdPicker('hdAddFile', HD.busy ? 'Uploading…' : 'Add evidence')}<span class="muted xs">Photos, PDF, documents or a short video, up to ${HD_FILE_MB} MB each. Everyone on this ticket is told.</span></div>`
      : '');
  return {
    title: t.id + ' · ' + t.title,
    size: 'lg',
    foot: '<button class="btn" data-act="closeModal">Close</button>',
    body:
      `<div class="row">${hdSt(t.status)}${hdPr(t.prio)}${hdSla(t)}${t.hold ? `<span class="muted xs">${esc(t.hold)}</span>` : ''}</div>${steps}<p class="hdtext">${esc(t.desc)}</p>` +
      dl([
        ['Category', esc(hdCat(t.cat).name + ' › ' + t.sub)],
        ['Team', esc(hdCat(t.cat).team)],
        ['Location', esc(branchName(t.branch) + ', ' + t.area)],
        ['Raised by', esc(t.byName + ' · ' + t.byRole) + ' · ' + fDT(t.at)],
        ['Resolve by', fDT(new Date(hdDue(t)).toISOString())],
        ['Assignee', t.asg ? esc(t.asgName) : '<span class="faint">Unassigned</span>'],
        ['Root cause', esc(t.root)],
        ...(t.asset ? [['Asset tag', esc(t.asset)]] : []),
      ]) +
      (sub
        ? `<div class="hdsub">${sub()}${c.mode === 'cancel' ? '' : stepEv()}<div class="row" style="margin-top:10px">${b(HD.busy ? 'Saving…' : okText, 'hdDo', c.mode === 'cancel' ? 'danger' : 'primary', `data-do="${c.mode}"${HD.busy ? ' disabled' : ''}`)}${mode('Back', '')}</div></div>`
        : `<div class="row" style="margin-top:12px">${acts.join('')}</div>`) +
      evidence +
      `<div class="sec">Activity</div><ul class="hdtl">${t.act.map((e) => `<li class="${e.type}"><div><b>${esc(e.name)}</b> <span class="muted xs">${fDT(e.at)}</span>${e.type === 'note' ? ' ' + bdg('Internal', 'warn') : ''}</div><div class="hdtext">${e.type === 'file' && fileOf(e.file) ? 'Evidence added' + (e.step ? ' with ' + esc(e.step.toLowerCase()) : '') + ': ' + fileLink(fileOf(e.file), esc(fileOf(e.file).name)) : esc(e.text)}</div></li>`).join('')}</ul>` +
      (live || t.status === 'Resolved'
        ? `<div class="f"><label for="hd_comment">Add a comment</label><textarea id="hd_comment" rows="2" data-input="hdComment" placeholder="Update, question or extra detail">${esc(c.text)}</textarea></div>${c.mode ? '' : stepEv()}<div class="row" style="margin-top:8px">${run(HD.busy ? 'Saving…' : 'Post comment', 'comment')}${t.mine ? '<label class="chk"><input type="checkbox" id="hd_internal"> <span>Internal note, hidden from the requester</span></label>' : ''}</div>`
        : ''),
  };
};
INP.hdComment = (el) => {
  HD.cur.text = el.value;
};
CHG.hdEvPick = (el) => {
  HD.cur.ev = [...(HD.cur.ev || []), ...hdCheckFiles([...el.files])].slice(0, 20);
  render();
};
ACT.hdEvUnpick = (d) => {
  (HD.cur.ev || []).splice(+d.i, 1);
  render();
};
ACT.hdMode = (d) => {
  HD.cur.mode = d.m;
  if (d.m === 'recat') HD.cur.rc = { cat: HD.cur.t.cat, sub: '', why: '' };
  render();
};
CHG.hdRc = (el) => {
  const rc = HD.cur.rc;
  rc[el.name] = el.value;
  if (el.name === 'cat') rc.sub = '';
  render();
};
INP.hdRcWhy = (el) => {
  HD.cur.rc.why = el.value;
};
CHG.hdAddFile = async (el) => {
  const st = HD,
    id = st.cur?.id,
    files = hdCheckFiles([...el.files]);
  if (!id || !files.length || st.busy) return;
  st.busy = true;
  render();
  const sent = await hdUploadAll(id, files);
  st.busy = false;
  if (HD !== st || !S) return;
  if (sent) toast(sent === 1 ? 'Evidence added' : sent + ' files added', 'ok');
  // The ticket again, with its files and the activity entry
  req('GET', '/helpdesk/tickets/' + encodeURIComponent(id))
    .then((r) => {
      if (st.cur?.id === id) hdShow(r);
    })
    .catch((e) => toast(e.message, 'err'))
    .finally(() => {
      if (HD === st && S) render();
    });
};
ACT.hdDo = (d) => {
  const val = (id) => document.getElementById(id)?.value || '';
  // An empty choice would mean "unassign" to the server
  if (d.do === 'reassign' && !val('hd_to')) return setErr(document.querySelector('.modal'), 'to', 'Select a person');
  const body = {
    assignMe: () => ({ do: 'assign', to: S.user }),
    reassign: () => ({ do: 'assign', to: val('hd_to'), note: val('hd_why') }),
    recat: () => ({ do: 'recat', cat: HD.cur.rc.cat, sub: HD.cur.rc.sub, reason: HD.cur.rc.why }),
    resolve: () => ({ do: 'resolve', root: val('hd_root'), note: val('hd_note') }),
    hold: () => ({ do: 'hold', reason: val('hd_reason') }),
    reopen: () => ({ do: 'reopen', text: val('hd_text') }),
    close: () => ({ do: 'close' }),
    comment: () => ({
      do: 'comment',
      text: val('hd_comment'),
      internal: !!document.getElementById('hd_internal')?.checked,
    }),
  }[d.do];
  hdAct(body ? body() : { do: d.do });
};
const HD_STEP_NAME = {
  assign: 'Reassign',
  hold: 'Put on hold',
  recat: 'Change category',
  resolve: 'Resolve',
  close: 'Close',
  reopen: 'Reopen',
  comment: 'Comment',
};
function hdAct(body) {
  const st = HD,
    id = st.cur.id;
  if (st.busy) return;
  if (body.do === 'comment' && !String(body.text || '').trim() && (st.cur.ev || []).length)
    body.text = 'Evidence attached'; // a comment that is only files
  const ev = (st.cur.ev || []).slice(),
    step = HD_STEP_NAME[body.do];
  st.busy = true;
  render();
  // The evidence of the step goes first, while the ticket still accepts files (closing ends that)
  const upload = ev.length && step ? hdUploadAll(id, ev, step) : Promise.resolve(0);
  upload
    .then((sent) => {
      if (ev.length && sent < ev.length) toast(sent + ' of ' + ev.length + ' files attached', 'err');
      if (sent && st.cur) st.cur.ev = [];
      return req('POST', '/helpdesk/tickets/' + encodeURIComponent(id) + '/action', body);
    })
    .then((r) => {
      st.busy = false;
      if (HD !== st || !S) return;
      const text = body.do === 'comment' ? '' : st.cur?.text || '';
      if (st.cur?.id === id) {
        if (r.ticket) {
          hdShow(r);
          st.cur.text = text;
        } else if (S.modal?.t === 'hdTicket') S.modal = null; // handed over, no longer in the own view
      }
      toast(body.do === 'comment' ? 'Comment added' : id + (r.ticket ? ': ' + r.ticket.status : ' handed over'), 'ok');
      render();
      return hdLoad(true);
    })
    .catch((e) => {
      st.busy = false;
      if (HD !== st || !S) return;
      // Keep what was typed: show the problem at its field, or as a message
      const box = document.querySelector('.modal'),
        field = e.body?.details?.field;
      if (box && field && box.querySelector(`[data-f="${field}"]`)) setErr(box, field, e.message);
      else toast(e.message, 'err');
      if (body.do === 'assign') render(); // the list shows the real assignee again
    });
}

/* ---------- settings ---------- */
PAGES.hdSettings = () => {
  const gate = hdGate('Helpdesk settings');
  if (gate) return gate;
  const s = HD.data.settings;
  if (!s)
    return ph('Helpdesk settings', '') + card('', emptyBox('No access', 'Your role cannot change these settings.'));
  const staff = S.staff.filter((x) => x.status !== 'Inactive' && !x.archived);
  const use = {
    Critical: 'Safety issue, or all classes blocked',
    High: 'A class or customer is blocked',
    Medium: 'Work slowed, a workaround exists',
    Low: 'Cosmetic, or it can wait',
  };
  const empty = s.teamNames.filter((t) => !s.teams[t].length);
  return (
    ph('Helpdesk settings', 'Support teams, target times and the areas staff can choose') +
    (empty.length
      ? `<div class="banner">${ic('alert')}<span>No members yet: <b>${esc(empty.join(', '))}</b>. Until you add someone, the System Administrators are told about new tickets for ${empty.length > 1 ? 'these teams' : 'this team'}.</span></div>`
      : '') +
    `<form data-submit="hdSettings" novalidate><div class="grid g2">${card(
      'Support teams',
      `<p class="muted sm" style="margin-top:0">Members see and handle every ticket of their team, at all branches.</p>${s.teamNames
        .map(
          (t, i) =>
            `<details class="hdteam"><summary><b>${esc(t)}</b> <span class="muted xs">${esc(s.teams[t].map(staffName).join(', ') || 'No members')}</span></summary><div class="hdmembers">${staff.map((x) => `<label class="chk"><input type="checkbox" data-team="${i}" value="${esc(x.id)}"${s.teams[t].includes(x.id) ? ' checked' : ''}> <span>${esc(x.name)} <span class="muted xs">${esc(x.role)}</span></span></label>`).join('')}</div></details>`,
        )
        .join('')}`,
    )}${card(
      'Target time to resolve',
      `<div class="fgrid">${HD.data.prios.map((p) => F(p + ' (hours)', 'sla_' + p, { t: 'number', min: 1, max: 720, step: '1', v: s.sla[p], req: 1, help: use[p] })).join('')}</div><p class="muted xs">Counted around the clock from when the ticket was raised; time on hold does not count. A change also applies to the figures of earlier tickets.</p><p class="muted xs">Reminders: the assignee at 75% of the target, the team when it is missed, Management at twice the target.</p>`,
    )}</div><div style="height:14px"></div>${card(
      'Areas in each branch',
      `<div class="fgrid">${HD.data.branches.map((b) => F(b.name, 'areas_' + b.id, { t: 'textarea', rows: 5, v: b.areas.join('\n'), help: 'One area per line' })).join('')}</div>`,
    )}<div style="height:14px"></div>${card(
      'Categories and routing',
      `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Category</th><th>Sub-categories</th><th>Goes to</th><th>Usual priority</th></tr></thead><tbody>${Object.values(
        HD.data.cats,
      )
        .map(
          (c) =>
            `<tr><td><b>${esc(c.name)}</b></td><td class="muted">${esc(c.subs.join(', '))}</td><td>${esc(c.team)}</td><td>${hdPr(c.prio)}</td></tr>`,
        )
        .join('')}</tbody></table></div>`,
      { np: 1 },
    )}<div class="row" style="margin-top:14px"><button class="btn primary" type="submit">Save settings</button></div></form>`
  );
};
SUB.hdSettings = (d, f) => {
  const s = HD.data.settings,
    btn = f.querySelector('button[type=submit]');
  clearErrs(f);
  btn.disabled = true;
  req('PUT', '/helpdesk/settings', {
    sla: Object.fromEntries(HD.data.prios.map((p) => [p, d['sla_' + p]])),
    teams: Object.fromEntries(
      s.teamNames.map((t, i) => [t, [...f.querySelectorAll(`[data-team="${i}"]:checked`)].map((x) => x.value)]),
    ),
    areas: Object.fromEntries(HD.data.branches.map((b) => [b.id, String(d['areas_' + b.id] || '').split('\n')])),
  })
    .then(() => {
      toast('Helpdesk settings saved', 'ok');
      return hdLoad(true);
    })
    .catch((e) => {
      btn.disabled = false;
      const field = e.body?.details?.field;
      if (field && f.querySelector(`[data-f="${field}"]`)) setErr(f, field, e.message);
      else toast(e.message, 'err');
    });
};

/* ---------- pop-up: helpdesk updates waiting for this user ---------- */
// Shown when the CRM opens, and when new updates arrive with the background refresh (src/api/load.js). Each update
// pops up once per sign-in; "Later" leaves it unread under Notifications.
const HD_POP = { user: '', seen: new Set(), ids: [] };
const hdPopList = () => HD_POP.ids.map((id) => S.notifs.find((n) => n.id === id)).filter((n) => n && !n.read);
function hdPopCheck() {
  if (!S || S.modal || !can('helpdesk', 'V')) return;
  if (HD_POP.user !== S.user) Object.assign(HD_POP, { user: S.user, seen: new Set(), ids: [] });
  const fresh = visNotifs().filter((n) => n.type === 'helpdesk' && !n.read && !HD_POP.seen.has(n.id));
  if (!fresh.length) return;
  fresh.forEach((n) => HD_POP.seen.add(n.id));
  HD_POP.ids = fresh.map((n) => n.id);
  openModal('hdPop');
}
MODALS.hdPop = () => {
  const list = hdPopList(),
    show = list.slice(0, 8);
  return {
    title: 'Helpdesk updates',
    body: list.length
      ? `<p class="muted sm" style="margin-top:0">${list.length === 1 ? 'An update on a ticket you are part of.' : list.length + ' updates on tickets you are part of.'}</p>${show
          .map(
            (n) =>
              `<div class="nt un"><span class="sv ${n.sev === 'info' ? '' : n.sev}"></span><div style="flex:1;min-width:0"><div>${esc(n.text)}</div><div class="muted xs">${fDT(n.at)} · ${rel(n.at)}</div></div><button class="btn sm primary" data-act="hdPopOpen" data-id="${esc(n.id)}">Open</button></div>`,
          )
          .join(
            '',
          )}${list.length > show.length ? `<p class="muted xs">And ${list.length - show.length} more under Notifications.</p>` : ''}`
      : emptyBox('All caught up', 'Nothing new on your tickets.'),
    foot: `<button class="btn" data-act="hdPopLater">Later</button><button class="btn primary" data-act="hdPopRead">Mark all as read</button>`,
  };
};
Object.assign(ACT, {
  hdPopOpen(d) {
    const n = S.notifs.find((x) => x.id === d.id);
    if (!n) return;
    n.read = true;
    S.modal = null;
    go('hdTickets', { open: n.route?.open });
  },
  hdPopLater() {
    closeModal();
  },
  hdPopRead() {
    hdPopList().forEach((n) => (n.read = true));
    closeModal();
    toast('Helpdesk updates marked as read', 'ok');
  },
});
