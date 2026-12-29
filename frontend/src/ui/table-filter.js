/* Filters above every longer list: search, a date range and drop-downs, worked out from the list's own columns.
   table() in kit.js adds them by itself; other lists (boards, cards) call listFilter(). What a column can say:
     nf: 1     no drop-down (the page has its own filter for it)
     dh: '…'   name of the date inside the cell, when the header names something else
     multi: 1  the cell holds several values separated by commas
   Options of a list:  flt: 0 no filters · q: 0 no search (the page has one) · nd: 1 no date range ·
     fx: [columns] to filter by that are not shown ·
     qg: 'name'  lists on one screen share one search box (shown with the first of them that has filters). */
const TF_MIN = 5; // shorter lists need no filters
const TF_PICKS = 5;
const TF_HEAD = [
  /^branch$/,
  /^(counsellor|assigned to|assignee)$/,
  /^(programme|current programme|product)$/,
  /^(status|stage|programme status|result|sla|membership|employment|eligible)$/,
  /^(type|call type|category|source|role|method|channel|direction|call|automation|integration|module)$/,
  /^(payment|payment status|decision|availability|access|priority|lms|mode|package|approver)$/,
  /^(user|action|by|requested by|administrator|template|operation|lost reason|outcome|reason)$/,
];
const TF_COLS = {}; // columns of each list as last shown, for tableShown()

const tfText = (html) =>
  String(html == null ? '' : html)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
const tfHead = (c) => tfText(c.h).replace(/\s*\(.*?\)/g, '');
const tfRank = (c) => (c.nf ? -1 : TF_HEAD.findIndex((x) => x.test(tfHead(c).toLowerCase())));
/** Main text of a cell: the part above a second, smaller line. */
const tfMain = (c, r) => tfText(String(c.f(r) ?? '').split(/<div|<br/)[0]);
const tfValues = (c, r) => (c.multi ? tfMain(c, r).split(/,\s*/) : [tfMain(c, r)]).filter(Boolean);
const tfIsDate = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\d($|[T ])/.test(v);
/** The date of a cell: its sort value, else the first date it formats (fD, fDT and rel report it to dateTap). */
function tfDate(c, r) {
  const v = c.s && c.s(r);
  if (tfIsDate(v)) return v;
  dateTap = [];
  try {
    const text = tfText(c.f(r));
    return dateTap[0] || (tfIsDate(text) ? text : '');
  } finally {
    dateTap = null;
  }
}
const tfDay = (v) => {
  const s = typeof v === 'string' ? v : new Date(v).toISOString();
  return s.length > 10 ? dayKey(s) : s;
};
/** The filter choice of a list. Opening another record (lead, student) starts with a clean one. */
function tfState(id) {
  const T = S.tbl[id] || (S.tbl[id] = { page: 1, sort: null, dir: 1 }),
    at = S.route.id || '';
  if (!T.flt || T.flt.at !== at) T.flt = { at, q: '', from: '', to: '', dc: '', pick: {} };
  return T.flt;
}
/** Shared search of the lists of one screen (qg): its text and the lists that use it. */
function tfGroup(g) {
  const k = 'qg:' + g,
    at = S.route.id || '';
  const G = S.tbl[k] && S.tbl[k].at === at ? S.tbl[k] : (S.tbl[k] = { at, q: '', ids: [] });
  return G;
}
let TF_QG_DRAWN = null; // groups whose search box is already on the screen being drawn
const tfQgDrawn = (g) => {
  if (!TF_QG_DRAWN) {
    TF_QG_DRAWN = {};
    queueMicrotask(() => (TF_QG_DRAWN = null)); // one screen is drawn in one go
  }
  const was = !!TF_QG_DRAWN[g];
  TF_QG_DRAWN[g] = 1;
  return was;
};
const tfOn = (F) => !!(F.q.trim() || F.from || F.to || Object.values(F.pick).some(Boolean));
const tfDateName = (c) => c.dh || tfHead(c);
function tfApply(F, def, rows) {
  if (!tfOn(F)) return rows;
  const { cols, dates } = def,
    words = F.q.toLowerCase().split(/\s+/).filter(Boolean);
  const day = (F.from || F.to) && (dates.find((c) => tfDateName(c) === F.dc) || dates[0]);
  const picks = Object.entries(F.pick)
    .filter((p) => p[1])
    .map(([h, v]) => [cols.find((c) => tfHead(c) === h), v])
    .filter((p) => p[0]);
  return rows.filter((r) => {
    if (!picks.every(([c, v]) => tfValues(c, r).includes(v))) return false;
    if (day) {
      const d = tfDate(day, r);
      if (!d || (F.from && tfDay(d) < F.from) || (F.to && tfDay(d) > F.to)) return false;
    }
    if (!words.length) return true;
    const text = cols
      .map((c) => tfText(c.f(r)))
      .join(' ')
      .toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
/** The rows of a list the user sees with the current filters, for totals and exports next to it. */
const tableShown = (id, rows) => (TF_COLS[id] && S.tbl[id]?.flt ? tfApply(tfState(id), TF_COLS[id], rows) : rows);

/** Returns the filter bar (empty for a short list) and the rows that match. */
function listFilter(id, cols, rows, o) {
  o = o || {};
  if (o.flt === 0) return { bar: '', rows };
  const F = tfState(id),
    G = o.qg && o.q !== 0 ? tfGroup(o.qg) : null;
  if (G) {
    F.q = G.q;
    if (!G.ids.includes(id)) G.ids.push(id);
  }
  if (rows.length < TF_MIN && !tfOn(F)) return { bar: '', rows };
  const all = cols.concat(o.fx || []).filter((c) => tfHead(c)),
    sample = rows.slice(0, 25),
    dates = o.nd ? [] : all.filter((c) => sample.some((r) => tfDate(c, r))),
    def = (TF_COLS[id] = { cols: all, dates });
  const sel = (key, cur, blank, opts) =>
    `<select data-change="tf" data-t="${esc(id)}" data-k="${esc(key)}" aria-label="${esc(blank || 'Date to filter by')}">${blank ? `<option value="">${esc(blank)}: all</option>` : ''}${opts.map((v) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(v === '—' ? 'None' : v)}</option>`).join('')}</select>`;
  const picks = all
    .map((c, i) => ({ c, i, n: tfRank(c), h: tfHead(c) }))
    .filter((x) => x.n >= 0)
    .sort((a, b) => a.n - b.n || a.i - b.i)
    .filter((x, i, l) => l.findIndex((y) => y.h === x.h) === i)
    .map((x) => {
      const cur = F.pick[x.h] || '',
        vals = new Set(rows.flatMap((r) => tfValues(x.c, r)));
      // One value, or nearly a different one in every row: nothing to choose from
      const useful = vals.size > 1 && vals.size <= 60 && (vals.size <= 12 || vals.size < rows.length * 0.7);
      if (!useful && !cur) return '';
      if (cur) vals.add(cur);
      const opts = [...vals].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      return sel('pick:' + x.h, cur, x.h, opts);
    })
    .filter(Boolean)
    .slice(0, TF_PICKS);
  const names = dates.map(tfDateName),
    dc = names.includes(F.dc) ? F.dc : names[0];
  const day = (k, label) =>
    `<label class="row sm muted">${label} <input type="date" id="tf_${esc(id)}_${k}" value="${F[k]}" data-change="tf" data-t="${esc(id)}" data-k="${k}"></label>`;
  const search =
    o.q === 0 || (G && tfQgDrawn(o.qg))
      ? ''
      : G
        ? `<input type="search" id="tf_qg_${esc(o.qg)}" data-input="tfQG" data-g="${esc(o.qg)}" placeholder="Search these lists" value="${esc(G.q)}" aria-label="Search the lists on this screen">`
        : `<input type="search" id="tf_${esc(id)}_q" data-input="tfQ" data-t="${esc(id)}" placeholder="Search this list" value="${esc(F.q)}" aria-label="Search this list">`;
  const when = dates.length
    ? `<span class="row tf-when">${names.length > 1 ? sel('dc', dc, '', names) : `<span class="sm muted">${esc(dc)}</span>`}${day('from', 'From')}${day('to', 'To')}</span>`
    : '';
  const shown = tfApply(F, def, rows);
  const tail = tfOn(F)
    ? `<button type="button" class="btn sm ghost" data-act="tfClear" data-t="${esc(id)}">Clear</button><span class="muted xs">${shown.length} of ${rows.length}</span>`
    : '';
  const any = search || picks.length || when;
  return { bar: any ? `<div class="tb tf">${search}${picks.join('')}${when}${tail}</div>` : '', rows: shown };
}
const tfFirstPage = (id) => {
  if (S.tbl[id]) S.tbl[id].page = 1;
};
CHG.tf = (el) => {
  const { t, k } = el.dataset,
    F = tfState(t);
  if (el.type === 'date' && el.value && el.value < '2000') return; // the year is still being typed
  if (k.startsWith('pick:')) F.pick[k.slice(5)] = el.value;
  else F[k] = el.value;
  tfFirstPage(t);
  render();
};
INP.tfQG = (el) => {
  const G = tfGroup(el.dataset.g);
  G.q = el.value;
  G.ids.forEach(tfFirstPage);
  render();
};
INP.tfQ = (el) => {
  tfState(el.dataset.t).q = el.value;
  tfFirstPage(el.dataset.t);
  render();
};
ACT.tfClear = (d) => {
  // a list sharing the screen's search clears that search too
  Object.keys(S.tbl)
    .filter((k) => k.startsWith('qg:') && (S.tbl[k].ids || []).includes(d.t))
    .forEach((k) => {
      S.tbl[k].q = '';
    });
  delete S.tbl[d.t].flt;
  tfFirstPage(d.t);
  render();
};
// Inside a form, Enter in the search box must not save the form
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches?.('.tf input')) e.preventDefault();
});
