/* Call dashboard (tab on the Dashboard): planned calls, new leads and what happened to each call, by branch and by
   counsellor. Every number opens the list behind it; both come from cdCalls / cdLeads, so they cannot differ.
   It reads the leads, follow-ups, calls and messages already loaded for the signed-in user. */
GROUPS.find((g) => g.id === 'dash').tabs.push(['dashCalls', 'Call dashboard', 'phone', '*calls']);
ACCESS.dashCalls = ['*calls'];

const CD_KEY = { Connected: 'c', 'Not reached': 'nr', Rescheduled: 'rs', Pending: 'pe', Overdue: 'ov' };
const CD_HELP = {
  Connected: 'A call connected and the counsellor spoke to the family',
  'Not reached': 'Completed with "No answer" or "Wrong number", or attempts were made and none connected',
  Rescheduled: 'Moved to a later time with a reason',
  Pending: 'Not attempted yet, the planned time is not long past',
  Overdue: `Not attempted on its day, more than ${CALL_GRACE_MIN} minutes after the planned time`,
};
const newCd = (user) => ({ user, day: 0, cb: '', list: null, lead: '', task: '', chan: 'All', top: 0, busy: false });
let CD = newCd('');
/** The module state belongs to the signed-in user: nothing is carried over to the next one. */
function cdState() {
  if (CD.user !== S.user) CD = newCd(S.user);
  return CD;
}

/* ---------- data ---------- */
const cdOff = (b) => branchHours(slaBranch(b)).offset;
const cdKey = (b, day) => callDay(Date.now() + day * 864e5, cdOff(b));
const cdLabel = (key) =>
  new Date(key + 'T00:00:00Z').toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
/** "Today 14:30", "Tue 15 Dec 10:00": in the branch's own time. */
function cdWhen(at, b) {
  const off = cdOff(b),
    key = callDay(at, off),
    n = Math.round((Date.parse(key) - Date.parse(cdKey(b, 0))) / 864e5);
  return ({ 0: 'Today', '-1': 'Yesterday', 1: 'Tomorrow' }[n] || cdLabel(key)) + ' ' + callTime(at, off);
}
const cdTries = (l, calls) => [
  ...calls
    .filter((c) => c.dir !== 'Incoming' || c.status === 'Completed')
    .map((c) => ({ ...c, ok: c.status === 'Completed' && !/wrong number/i.test(c.outcome || '') })),
  // A phone conversation written in the conversation log is a call as well
  ...(l.events || [])
    .filter((e) => e.type === 'conv' && e.conv?.ch === 'Phone call')
    .map((e) => ({
      at: e.conv.when || e.at,
      ok: true,
      status: 'Completed',
      outcome: 'Conversation logged',
      notes: e.conv.ctx,
    })),
];
/** Leads, planned calls and attempts of the signed-in user's view; a counsellor gets the own ones. */
function cdModel() {
  const by = (list) => {
    const m = new Map();
    list.forEach((x) => (m.has(x.lead) ? m.get(x.lead).push(x) : m.set(x.lead, [x])));
    return m;
  };
  const leads = new Map(leadScope().map((l) => [l.id, l])),
    tasks = by(S.tasks),
    calls = by(S.calls),
    memo = new Map(),
    own = me().role === 'Counsellor' ? S.user : '';
  const of = (id) => {
    if (!memo.has(id))
      memo.set(
        id,
        callStatuses(
          (tasks.get(id) || []).filter(isCallTask),
          cdTries(leads.get(id), calls.get(id) || []),
          cdOff(leads.get(id).branch),
          Date.now(),
        ),
      );
    return memo.get(id);
  };
  return { leads, tasks, calls, of, own };
}
function cdCalls(m, f) {
  const days = {},
    out = [];
  m.leads.forEach((l) => {
    if (f.branch != null && l.branch !== f.branch) return;
    const day = (days[l.branch] ||= cdKey(l.branch, f.day)),
      off = cdOff(l.branch);
    (m.tasks.get(l.id) || []).forEach((t) => {
      if (!isCallTask(t) || callDay(t.due, off) !== day || (m.own && t.cslr !== m.own)) return;
      if (f.cslr != null && (t.cslr || '') !== f.cslr) return;
      const r = m.of(l.id).get(t.id);
      if (r.st && (!f.st || r.st === f.st)) out.push({ t, l, ...r });
    });
  });
  return out.sort((a, b) => Date.parse(a.t.due) - Date.parse(b.t.due));
}
function cdLeads(m, f) {
  return [...m.leads.values()]
    .filter(
      (l) =>
        l.enq &&
        (f.branch == null || l.branch === f.branch) &&
        (f.cslr == null || (l.cslr || '') === f.cslr) &&
        (!m.own || l.cslr === m.own) &&
        callDay(l.enq, cdOff(l.branch)) === cdKey(l.branch, f.day),
    )
    .sort((a, b) => Date.parse(b.enq) - Date.parse(a.enq));
}
/** One row per counsellor and branch; counsellors without calls are listed too, so that nobody is missing. */
function cdRows(m, day) {
  const rows = new Map();
  const row = (branch, cslr) => {
    const k = branch + '|' + cslr;
    if (!rows.has(k)) rows.set(k, { branch, cslr, n: 0, p: 0, c: 0, nr: 0, rs: 0, pe: 0, ov: 0 });
    return rows.get(k);
  };
  S.branches
    .filter((b) => inScope(b.id) && !b.archived && b.status !== 'Closed')
    .forEach((b) => {
      S.staff
        .filter((s) => s.role === 'Counsellor' && s.status === 'Active' && staffBranches(s).includes(b.id))
        .filter((s) => !m.own || s.id === m.own)
        .forEach((s) => row(b.id, s.id));
      if (!m.own) row(b.id, '');
    });
  cdLeads(m, { day }).forEach((l) => row(l.branch, l.cslr || '').n++);
  cdCalls(m, { day }).forEach((x) => {
    const r = row(x.l.branch, x.t.cslr || '');
    r.p++;
    r[CD_KEY[x.st]]++;
  });
  return [...rows.values()];
}
const cdSum = (rows) =>
  rows.reduce(
    (a, r) => {
      Object.keys(a).forEach((k) => (a[k] += r[k]));
      return a;
    },
    { n: 0, p: 0, c: 0, nr: 0, rs: 0, pe: 0, ov: 0 },
  );
const cdBranch = (id) => (id ? branchName(id) : 'No branch yet');

/* ---------- page ---------- */
const cdChip = (s) => `<span class="cd-st"><i class="cd-dot" style="--cd-dot:var(--cd-${CD_KEY[s]})"></i>${s}</span>`;
const cdOpen = (mode, st, branch, cslr) =>
  `data-act="cdList" data-mode="${mode}" data-st="${st}"${branch != null ? ` data-branch="${esc(branch)}"` : ''}${cslr != null ? ` data-cslr="${esc(cslr)}"` : ''}`;
const cdNum = (v, attrs) =>
  `<td class="r num">${v ? `<button class="cd-n" ${attrs}>${v}</button>` : '<span class="faint">0</span>'}</td>`;
const cdMix = (r) =>
  `<td><div class="cd-mix" title="${esc(['Calls planned: ' + r.p, ...CALL_ST.map((s) => s + ': ' + r[CD_KEY[s]])].join('\n'))}">${CALL_ST.map((s) => (r[CD_KEY[s]] ? `<i style="flex:${r[CD_KEY[s]]};background:var(--cd-${CD_KEY[s]})"></i>` : '')).join('')}</div></td>`;
const cdRow = (name, r, branch, cslr, cls) =>
  `<tr class="${cls || ''}"><td>${name}</td>${cdNum(r.n, cdOpen('leads', '', branch, cslr))}${cdNum(r.p, cdOpen('calls', '', branch, cslr))}${CALL_ST.map((s) => cdNum(r[CD_KEY[s]], cdOpen('calls', s, branch, cslr))).join('')}${cdMix(r)}</tr>`;
const cdTable = (first, body) =>
  `<div class="tbl-wrap"><table class="tbl cd-tbl"><thead><tr><th>${first}</th>${['New leads', 'Calls planned', ...CALL_ST].map((h) => `<th class="r">${h}</th>`).join('')}<th>Status mix</th></tr></thead><tbody>${body}</tbody></table></div>`;
const cdZone = (b) => (cdOff(b) === 330 ? 'India time' : 'Dubai time');

PAGES.dashCalls = () => {
  const st = cdState(),
    m = (st.m = cdModel()),
    rows = cdRows(m, st.day),
    all = cdSum(rows);
  const brs = [...new Set(rows.map((r) => r.branch))];
  if (st.cb && !brs.includes(st.cb)) st.cb = '';
  const pct = (v) => (all.p ? Math.round((100 * v) / all.p) + '% of planned' : ''),
    acted = all.c + all.nr + all.rs,
    free = m.own ? 0 : cdLeads(m, { day: st.day, cslr: '' }).length;
  const tile = (s, sub) =>
    kpi(
      s,
      all[CD_KEY[s]],
      sub || pct(all[CD_KEY[s]]),
      cdOpen('calls', s) + ` style="--cd-dot:var(--cd-${CD_KEY[s]})" title="${esc(CD_HELP[s])}"`,
      'cd-k',
    );
  const days = [0, -1, -2, -3, -4, -5, -6].map(
    (d) =>
      `<option value="${d}"${d === st.day ? ' selected' : ''}>${d ? '' : 'Today · '}${cdLabel(callDay(Date.now() + d * 864e5, 240))}</option>`,
  );
  const name = (r) => (r.cslr ? esc(staffName(r.cslr)) : '<i class="muted">Unassigned</i>');
  const groups = brs
    .filter((b) => !st.cb || b === st.cb)
    .map(
      (b) =>
        (brs.length > 1
          ? `<tr class="cd-grp"><td colspan="9">${esc(cdBranch(b))} <span class="muted">· ${cdZone(b)}</span></td></tr>`
          : '') +
        rows
          .filter((r) => r.branch === b)
          .sort((x, y) => !x.cslr - !y.cslr || staffName(x.cslr).localeCompare(staffName(y.cslr)))
          .map((r) => cdRow(name(r), r, r.branch, r.cslr))
          .join(''),
    )
    .join('');
  const legend = `<div class="legend">${CALL_ST.map((s) => `<span title="${esc(CD_HELP[s])}"><i style="background:var(--cd-${CD_KEY[s]})"></i>${s}</span>`).join('')}</div>`;
  const branchTable =
    m.own && brs.length < 2
      ? ''
      : card(
          'Branch-wise',
          cdTable(
            'Branch',
            brs
              .map((b) =>
                cdRow(
                  `<button class="cd-n" data-act="cdBranch" data-b="${esc(b)}" title="Show counsellors">${esc(cdBranch(b))} ›</button>`,
                  cdSum(rows.filter((r) => r.branch === b)),
                  b,
                ),
              )
              .join('') + (brs.length > 1 ? cdRow('<b>All branches</b>', all, null, null, 'cd-tot') : ''),
          ),
          { np: 1, act: legend },
        ) + '<div style="height:14px"></div>';
  return (
    ph(
      'Call dashboard',
      m.own
        ? 'Your planned calls, new leads and what happened to each call'
        : esc(myScope().length > 1 ? 'All permitted branches' : branchName(myScope()[0])),
    ) +
    `<div class="card" style="margin-bottom:14px"><div class="tb"><select data-change="cdDay" aria-label="Date">${days.join('')}</select><span class="muted xs" style="margin-left:auto">Updated ${callTime(Date.now(), 240)} Dubai time. Days and times are those of each branch. Select a number to see the calls behind it.</span></div></div>` +
    (free
      ? `<div class="banner">${ic('alert')}<span><b>${free} new lead${free > 1 ? 's are' : ' is'} not assigned to a counsellor yet.</b></span><button class="btn sm" data-act="cdList" data-mode="leads" data-st="" data-cslr="">View</button></div>`
      : '') +
    `<div class="kpis">${kpi('New leads', all.n, free ? free + ' not assigned yet' : all.n && !m.own ? 'All assigned' : '', cdOpen('leads', ''))}${kpi('Calls planned', all.p, all.p ? `${acted} actioned (${Math.round((100 * acted) / all.p)}%)` : '', cdOpen('calls', ''))}${tile('Connected')}${tile('Not reached')}${tile('Rescheduled')}${tile('Pending', st.day ? 'Only for today' : 'Due later today')}${tile('Overdue')}</div>` +
    branchTable +
    `<div id="cdCounsellors">${card(m.own ? 'My calls' : 'Counsellor-wise', cdTable('Counsellor', groups), {
      np: 1,
      act:
        brs.length > 1
          ? `<select data-change="cdCb" aria-label="Branch"><option value="">All branches</option>${brs
              .filter(Boolean)
              .map((b) => `<option value="${esc(b)}"${b === st.cb ? ' selected' : ''}>${esc(cdBranch(b))}</option>`)
              .join('')}</select>`
          : branchTable
            ? ''
            : legend,
    })}</div>`
  );
};
CHG.cdDay = (el) => {
  CD.day = +el.value;
  render();
};
CHG.cdCb = (el) => {
  CD.cb = el.value;
  render();
};
ACT.cdBranch = (d) => {
  CD.cb = d.b;
  render();
  document.getElementById('cdCounsellors')?.scrollIntoView({ behavior: 'smooth' });
};

/* ---------- panel: the list behind a number ---------- */
const cdPanelTop = (y) => {
  const box = $('.modal .mb');
  if (box) box.scrollTop = y;
};
ACT.cdList = (d) => {
  Object.assign(CD, { lead: '', task: '', top: 0 });
  CD.list = { mode: d.mode, st: d.st, branch: d.branch, cslr: d.cslr, day: CD.day, q: '' };
  S.tbl.cd = { page: 1, sort: null, dir: 1 };
  openModal('cdPanel', { noFocus: true });
};
function cdListRows(m, f, st = f.st) {
  const q = f.q.trim().toLowerCase(),
    digits = q.replace(/[\s()+-]/g, '');
  const hit = (l) =>
    !q ||
    [l.parent, l.student, l.id, PNAME(l.prog)].join(' ').toLowerCase().includes(q) ||
    (/^\d{4,}$/.test(digits) && String(l.phone).replace(/\D/g, '').includes(digits));
  return f.mode === 'calls' ? cdCalls(m, { ...f, st }).filter((x) => hit(x.l)) : cdLeads(m, f).filter(hit);
}
const cdWho = (l) =>
  `<b>${esc(l.parent)}</b><div class="muted xs">${esc(l.student)}${l.age ? ', ' + esc(l.age) : ''} · ${esc(PNAME(l.prog))}</div>`;
const cdOwner = (id, b) =>
  (id ? esc(staffName(id)) : '<b style="color:var(--crit)">Unassigned</b>') +
  `<div class="muted xs">${esc(cdBranch(b))}</div>`;
/** The next open follow-up: the first that was not tried yet. */
function cdNext(m, l) {
  const open = (m.tasks.get(l.id) || [])
    .filter((t) => t.status === 'Pending' && !isNaN(Date.parse(t.due)))
    .sort((a, b) => Date.parse(a.due) - Date.parse(b.due));
  const tried = (t) => ['Connected', 'Not reached'].includes(m.of(l.id).get(t.id)?.st);
  return open.find((t) => !tried(t)) || open[open.length - 1];
}
const cdLate = (t) => Date.parse(t.due) + CALL_GRACE_MIN * 6e4 < Date.now();
const cdOutcome = (x) =>
  x.st === 'Rescheduled'
    ? x.t.resched?.reason || 'Rescheduled'
    : x.tries.length
      ? x.tries[x.tries.length - 1].outcome || x.t.outcome
      : ['Connected', 'Not reached'].includes(x.st)
        ? x.t.outcome
        : '';
const cdStage = (l) => (l.status === 'Open' ? l.stage : l.status === 'Converted' ? 'Converted' : l.status);
const CD_CALL_COLS = (m) => [
  { h: 'Planned', f: (x) => callTime(x.t.due, cdOff(x.l.branch)), s: (x) => x.t.due },
  { h: 'Lead', f: (x) => cdWho(x.l), s: (x) => String(x.l.parent).toLowerCase() },
  { h: 'Counsellor', f: (x) => cdOwner(x.t.cslr, x.l.branch), s: (x) => staffName(x.t.cslr) },
  { h: 'Call type', f: (x) => esc(x.t.type), s: (x) => x.t.type },
  { h: 'Status', nf: 1, f: (x) => cdChip(x.st), s: (x) => CALL_ST.indexOf(x.st) },
  {
    h: 'Attempts',
    f: (x) => {
      const a = x.tries[x.tries.length - 1];
      if (a)
        return `${x.tries.length}<div class="muted xs">${cdWhen(a.at, x.l.branch)} · ${esc(a.ok ? 'Connected' : a.status)}</div>`;
      return x.late.length
        ? `<span class="muted xs">Called later: ${cdWhen(x.late[0].at, x.l.branch)}</span>`
        : '<span class="faint">None</span>';
    },
    s: (x) => x.tries.length,
  },
  { h: 'Outcome', f: (x) => esc(cdOutcome(x)) || '<span class="faint">—</span>' },
  {
    h: 'Next follow-up',
    f: (x) => {
      const n = cdNext(m, x.l);
      return n
        ? `${cdWhen(n.due, x.l.branch)}<div class="muted xs">${esc(n.type)}</div>`
        : '<span class="faint">None</span>';
    },
  },
];
const CD_LEAD_COLS = (m) => [
  { h: 'Received', f: (l) => callTime(l.enq, cdOff(l.branch)), s: (l) => l.enq },
  { h: 'Lead', f: cdWho, s: (l) => String(l.parent).toLowerCase() },
  { h: 'Source', f: (l) => esc(l.src), s: (l) => l.src },
  { h: 'Assigned to', f: (l) => cdOwner(l.cslr, l.branch), s: (l) => staffName(l.cslr) },
  {
    h: 'First call',
    f: (l) => {
      const t = (m.tasks.get(l.id) || []).filter(isCallTask).sort((a, b) => Date.parse(a.due) - Date.parse(b.due))[0];
      const s = t && m.of(l.id).get(t.id).st;
      if (t) return `${cdWhen(t.due, l.branch)}<div>${s ? cdChip(s) : '<span class="muted xs">Cancelled</span>'}</div>`;
      return l.fc
        ? `${cdWhen(l.fc, l.branch)}<div>${cdChip('Connected')}</div>`
        : '<span class="faint">Not planned</span>';
    },
  },
  { h: 'Stage', f: (l) => esc(cdStage(l)), s: cdStage },
];
function cdListBody(m, f) {
  const rows = cdListRows(m, f),
    calls = f.mode === 'calls';
  const chips = calls
    ? `<span class="chips">${['', ...CALL_ST].map((s) => `<a class="chip${f.st === s ? ' on' : ''}" tabindex="0" data-act="cdSt" data-st="${s}">${s || 'All'} ${cdListRows(m, { ...f, q: '' }, s).length}</a>`).join('')}</span>`
    : '';
  return (
    `<div class="tb cd-tb">${chips}<input type="search" id="cdq" data-input="cdQ" placeholder="Parent, child, lead ID or last 4 digits" value="${esc(f.q)}" aria-label="Search this list">${m.own ? '' : `<button class="btn sm" data-act="cdCsv">${ic('download')} Export</button>`}</div>` +
    table('cd', calls ? CD_CALL_COLS(m) : CD_LEAD_COLS(m), rows, {
      ps: 50,
      q: 0,
      nd: 1, // one day is chosen on the page
      fx: [
        { h: 'Branch', f: (x) => esc(cdBranch((x.l || x).branch)) },
        { h: 'Programme', f: (x) => esc(PNAME((x.l || x).prog)) },
      ],
      row: (x) => `tabindex="0" data-act="cdLead" data-id="${esc((x.l || x).id)}" data-task="${esc(x.t?.id || '')}"`,
      et: calls ? 'No calls here' : 'No leads here',
      ed: 'Nothing matches this selection.',
    })
  );
}
function cdTitle(f) {
  const who = f.cslr == null ? '' : f.cslr ? staffName(f.cslr) : 'Unassigned',
    where = f.branch == null ? '' : cdBranch(f.branch);
  return [
    [who, where].filter(Boolean).join(', ') || (CD.m.own ? 'My calls' : 'All branches'),
    f.mode === 'leads' ? 'New leads' : f.st || 'Calls planned',
    cdLabel(cdKey(f.branch || '', f.day)),
  ].join(' · ');
}
ACT.cdSt = (d) => {
  CD.list.st = d.st;
  S.tbl.cd.page = 1;
  render();
};
INP.cdQ = (el) => {
  CD.list.q = el.value;
  S.tbl.cd.page = 1;
  render();
};
ACT.cdCsv = () => {
  const f = CD.list,
    m = CD.m,
    rows = tableShown('cd', cdListRows(m, f));
  // A leading = + - @ would be run as a formula by a spreadsheet
  const q = (v) =>
    '"' +
    String(v ?? '')
      .replace(/^[=+\-@\t\r]/, "'$&")
      .replace(/"/g, '""') +
    '"';
  const at = (iso, b) => (iso ? callDay(iso, cdOff(b)) + ' ' + callTime(iso, cdOff(b)) : '');
  const lead = {
    'Lead ID': (l) => l.id,
    Parent: (l) => l.parent,
    Child: (l) => l.student,
    Programme: (l) => PNAME(l.prog),
    Branch: (l) => cdBranch(l.branch),
  };
  const cols =
    f.mode === 'calls'
      ? {
          Planned: (x) => at(x.t.due, x.l.branch),
          ...Object.fromEntries(Object.entries(lead).map(([k, g]) => [k, (x) => g(x.l)])),
          Counsellor: (x) => staffName(x.t.cslr),
          'Call type': (x) => x.t.type,
          Status: (x) => x.st,
          Attempts: (x) => x.tries.length,
          'Last attempt': (x) => at(x.tries[x.tries.length - 1]?.at, x.l.branch),
          Outcome: cdOutcome,
          'Next follow-up': (x) => at(cdNext(m, x.l)?.due, x.l.branch),
        }
      : {
          Received: (l) => at(l.enq, l.branch),
          ...lead,
          Source: (l) => l.src,
          'Assigned to': (l) => staffName(l.cslr),
          Stage: cdStage,
        };
  const csv = [Object.keys(cols), ...rows.map((r) => Object.values(cols).map((g) => g(r)))]
    .map((r) => r.map(q).join(','))
    .join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  a.download = `${f.mode}-${cdKey(f.branch || '', f.day)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  addAudit('Call dashboard exported', 'Call dashboard', `${cdTitle(f)} (${rows.length} rows)`);
  toast(rows.length + ' rows downloaded', 'ok');
};

/* ---------- panel: one lead ---------- */
ACT.cdLead = (d) => {
  CD.top = $('.modal .mb')?.scrollTop || 0;
  Object.assign(CD, { lead: d.id, task: d.task, chan: 'All' });
  render();
  cdPanelTop(0);
};
ACT.cdBack = () => {
  CD.lead = '';
  render();
  cdPanelTop(CD.top);
};
ACT.cdChan = (d) => {
  CD.chan = d.k;
  render();
};
const cdMask = (p) => {
  p = String(p || '').replace(/[^\d+]/g, '');
  return p.length > 8 ? p.slice(0, 5) + ' ••• ' + p.slice(-4) : p ? '•••' : '';
};
const cdMaskMail = (e) => String(e || '').replace(/^(.).*(@.*)$/, '$1•••$2');
/** Everything exchanged with the family and what the system did, newest first. */
function cdLog(m, l) {
  const conv = { 'Phone call': 'Call', WhatsApp: 'WhatsApp', 'E-mail': 'Email' };
  const calls = (m.calls.get(l.id) || []).map((c) => ({
    at: c.at,
    ch: 'Call',
    dir: c.dir === 'Incoming' ? 'inbound' : 'outbound',
    by: c.by ? staffName(c.by) : 'System',
    head: c.status + (+c.dur ? ', ' + c.dur + ' min' : ''),
    text: [c.outcome, c.notes, c.remark?.text].filter(Boolean).join(' · '),
    rec: c.rec,
    good: c.status === 'Completed',
  }));
  const messages = S.comms
    .filter((c) => c.lead === l.id)
    .map((c) => ({
      at: c.at,
      ch: c.ch,
      dir: c.inbound ? 'inbound' : c.by === 'System' ? 'automatic' : 'outbound',
      by: c.inbound ? l.parent : c.by || 'System',
      head: c.subj || c.subject || '',
      text: String(c.text || '').slice(0, 600) + (c.inbound || !c.status ? '' : ' (' + c.status + ')'),
    }));
  const events = (l.events || [])
    .filter((e) => !['call', 'msg', 'mail'].includes(e.type)) // calls and messages are listed above
    .map((e) =>
      e.conv
        ? {
            at: e.conv.when || e.at,
            ch: conv[e.conv.ch] || 'In person',
            dir: conv[e.conv.ch] ? '' : String(e.conv.ch || '').toLowerCase(),
            by: e.by,
            head: 'Spoke with ' + String(e.conv.with || 'the family').toLowerCase(),
            text: e.conv.ctx + (e.conv.next ? ' · Next step: ' + e.conv.next : ''),
            good: true,
          }
        : { at: e.at, ch: 'System', dir: '', by: e.by || 'System', head: '', text: e.text },
    );
  return [...calls, ...messages, ...events].filter((e) => e.at).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
const cdRec = (url, label) =>
  /^https:\/\//.test(url || '') ? `<a href="${esc(url)}" target="_blank" rel="noopener">${label}</a>` : '';
function cdCallCard(t, r, b) {
  const list = [...r.tries, ...r.late];
  const rows = list
    .map(
      (x) =>
        `<tr><td>${cdWhen(x.at, b)}</td><td>${esc(x.ok ? 'Connected' : x.status === 'Completed' ? x.outcome : x.status)}${x.notes ? `<div class="muted xs">${esc(String(x.notes).slice(0, 300))}</div>` : ''}</td><td class="r num">${+x.dur ? x.dur + ' min' : '—'}</td><td>${cdRec(x.rec, 'Play') || '—'}</td></tr>`,
    )
    .join('');
  return card(
    `${esc(t.type)} · ${cdWhen(t.due, b)}`,
    (t.remarks ? `<p style="margin-top:0"><b>Purpose:</b> ${esc(t.remarks)}</p>` : '') +
      (list.length
        ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Attempt</th><th>Result</th><th class="r">Duration</th><th>Recording</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<p class="muted" style="margin:0">${['Connected', 'Not reached'].includes(r.st) ? 'Completed without a call record.' : 'No attempt yet.'}</p>`) +
      (r.late.length && r.st === 'Overdue'
        ? '<p class="muted xs">Called after the planned day, so that day keeps a missed call.</p>'
        : '') +
      (t.outcome ? `<p style="margin-bottom:0"><b>Outcome:</b> ${esc(t.outcome)}</p>` : '') +
      (t.resched
        ? `<p style="margin-bottom:0"><b>Rescheduled</b> to ${cdWhen(t.resched.to, b)}: ${esc(t.resched.reason)}</p>`
        : ''),
    { act: r.st ? cdChip(r.st) : '' },
  );
}
function cdNextCard(m, l) {
  const t = cdNext(m, l);
  if (t)
    return card(
      'Next follow-up',
      dl([
        [
          'Due',
          `<b>${cdWhen(t.due, l.branch)}</b>${cdLate(t) ? ' <span style="color:var(--crit)">(overdue)</span>' : ''}`,
        ],
        ['Type', esc(t.type)],
        ['Purpose', esc(t.remarks)],
        ['Owner', esc(staffName(t.cslr))],
      ]),
    );
  const why = l.lostReason || l.closeReason;
  return card(
    'Next follow-up',
    `<p class="muted" style="margin:0">${l.status === 'Open' ? (l.cslr ? 'No call planned yet.' : 'Waiting for assignment to a counsellor.') : 'No follow-up, the lead is ' + esc(String(l.status).toLowerCase()) + '.'}</p>${why ? `<p class="muted xs">Reason: ${esc(why)}</p>` : ''}`,
  );
}
function cdLeadBody(m, l) {
  const b = l.branch,
    t = (m.tasks.get(l.id) || []).find((x) => x.id === CD.task),
    r = t && m.of(l.id).get(t.id);
  const tries = cdTries(l, m.calls.get(l.id) || []),
    talk = tries.filter((x) => x.ok).sort((x, y) => Date.parse(y.at) - Date.parse(x.at))[0];
  const canRemind = r && t.status === 'Pending' && ['Pending', 'Overdue'].includes(r.st) && !m.own && t.cslr;
  const log = cdLog(m, l),
    chans = ['All', 'Call', 'WhatsApp', 'Email', 'In person', 'System'].filter(
      (c) => c !== 'In person' || log.some((e) => e.ch === c),
    ),
    shown = log.filter((e) => CD.chan === 'All' || e.ch === CD.chan);
  const meta = [
    ['Lead', esc(l.id)],
    ['Child', esc(l.student) + (l.age ? ', age ' + esc(l.age) : '') + (l.grade ? ', grade ' + esc(l.grade) : '')],
    ['Programme', esc(PNAME(l.prog))],
    ['Stage', esc(cdStage(l))],
    ['Branch', esc(cdBranch(b))],
    ['Counsellor', esc(staffName(l.cslr))],
    ['Source', esc(l.src)],
    ['Enquiry received', l.enq ? cdWhen(l.enq, b) : ''],
    ['Phone (masked)', esc(cdMask(l.phone))],
    ['E-mail (masked)', esc(cdMaskMail(l.email))],
    ['Call attempts', `${tries.length} (${tries.filter((x) => x.ok).length} connected)`],
    ['Last conversation', talk ? cdWhen(talk.at, b) : 'None yet'],
  ];
  return (
    `<div class="row" style="margin-bottom:12px"><button class="btn sm" data-act="cdBack">‹ Back to list</button>${r?.st ? cdChip(r.st) : ''}<span style="flex:1"></span>${canRemind ? `<button class="btn sm primary" data-act="cdRemind" data-id="${esc(t.id)}"${CD.busy ? ' disabled' : ''}>${ic('bell')} Remind ${esc(staffName(t.cslr))}</button>` : ''}<button class="btn sm" data-act="cdGo" data-id="${esc(l.id)}">Open lead in CRM</button></div>` +
    card(
      '',
      `<div class="cd-meta">${meta.map(([k, v]) => `<div><span class="muted xs">${k}</span><div>${v || '—'}</div></div>`).join('')}</div>`,
    ) +
    `<div class="grid g2" style="margin:14px 0">${r ? cdCallCard(t, r, b) : ''}${cdNextCard(m, l)}</div>` +
    card(
      `Communication log <span class="muted xs">${log.length} entries, newest first</span>`,
      shown.length
        ? `<ul class="hdtl">${shown.map((e) => `<li class="${e.good ? 'comment' : ''}"><div><b>${esc(e.by)}</b> ${bdg(e.ch + (e.dir ? ' · ' + e.dir : ''))} <span class="muted xs">${cdWhen(e.at, b)}</span></div><div class="hdtext">${e.head ? `<b>${esc(e.head)}</b>${e.text ? ' · ' : ''}` : ''}${esc(e.text)}</div>${cdRec(e.rec, 'Recording')}</li>`).join('')}</ul>`
        : emptyBox('No entries for this channel', ''),
      {
        act: `<span class="chips">${chans.map((c) => `<a class="chip${CD.chan === c ? ' on' : ''}" tabindex="0" data-act="cdChan" data-k="${c}">${c}</a>`).join('')}</span>`,
      },
    )
  );
}
ACT.cdGo = (d) => {
  S.modal = null;
  go('lead', { id: d.id });
};
ACT.cdRemind = (d) => {
  const st = CD;
  if (st.busy) return;
  st.busy = true;
  render();
  req('POST', '/tasks/' + encodeURIComponent(d.id) + '/remind')
    .then((r) => {
      if (CD !== st || !S) return;
      mergeDocs([
        { coll: 'leads', doc: r.lead },
        { coll: 'tasks', doc: r.task },
      ]);
      toast('Reminder sent to ' + staffName(r.task.cslr), 'ok');
    })
    .catch((e) => toast(e.message, 'err'))
    .finally(() => {
      st.busy = false;
      if (CD === st && S) render();
    });
};
MODALS.cdPanel = () => {
  const f = CD.list,
    m = (CD.m = CD.m || cdModel()), // the page below was drawn just before with the same data
    l = CD.lead && m.leads.get(CD.lead);
  return {
    size: 'drawer',
    title: l ? l.parent : cdTitle(f),
    body: l ? cdLeadBody(m, l) : cdListBody(m, f),
    foot: '<button class="btn" data-act="closeModal">Close</button>',
  };
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches?.('tr[data-act="cdLead"]')) e.target.click();
});
// Calls become overdue without any new record: show the current state every minute, also while the panel is open
setInterval(() => {
  if (!S || S.route.page !== 'dashCalls' || document.visibilityState !== 'visible') return;
  if (userIsTyping() || (S.modal && S.modal.t !== 'cdPanel')) return;
  render();
}, 60_000);
