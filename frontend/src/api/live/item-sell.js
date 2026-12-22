/* Item Sell: counter sales of items from branch stock, GST invoices and inventory (INR branches). */
// The screens only collect the cart. Prices, tax, stock and invoice numbers come from the server (/api/v1/sell), so this
// data lives in SELL and is not part of the records that are synchronised in the background.
Object.assign(ICONS, {
  cart: 'M2 2h2l2.7 12.4a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.6L22 7H5.1 M9 21h.01 M20 21h.01',
  box: 'M21 8l-9-5-9 5v8l9 5 9-5z M3 8l9 5 9-5 M12 13v8',
});
RES_LABEL.item_sales = 'Item sales & invoices';
RES_LABEL.inventory = 'Item inventory';
(function () {
  const at = GROUPS.findIndex((g) => g.id === 'pay') + 1;
  const tabs = [
    ['itemSell', 'Sell', 'cart', 'item_sales', 'C'],
    ['sellInvoices', 'Invoices', 'file', 'item_sales'],
    ['sellInventory', 'Inventory', 'box', 'inventory'],
  ];
  GROUPS.splice(at, 0, { id: 'sell', label: 'Item Sell', icon: 'cart', tabs });
  NAV.splice(at, 0, ['Item Sell', tabs]);
})();
Object.assign(ACCESS, {
  itemSell: ['item_sales', 'C'],
  sellInvoices: ['item_sales', 'V'],
  sellInventory: ['inventory', 'V'],
});

const emptySale = () => ({
  cart: [],
  ctype: 'walkin',
  stu: '',
  name: '',
  phone: '',
  method: 'Cash',
  ref: '',
  err: '',
  key: '',
});
const newSell = (user) => ({
  user,
  data: null, // { gstPct, cats, branches, items }
  at: 0,
  loading: false,
  error: '',
  branch: '',
  q: '',
  cat: '',
  busy: false,
  sale: emptySale(),
  inv: { q: '', branch: '', from: '', to: '', data: null, at: 0, ask: 0, loading: false, error: '' },
  stockQ: '',
});
let SELL = newSell('');
const SELL_FRESH_MS = 15_000; // other counters sell from the same stock

/** The module state belongs to the signed-in user: nothing is carried over to the next one. */
function sellState() {
  if (SELL.user !== S.user) SELL = newSell(S.user);
  return SELL;
}
function sellLoad(force) {
  const st = sellState();
  if (!force && (st.loading || Date.now() - st.at < SELL_FRESH_MS)) return Promise.resolve();
  st.loading = true;
  const show = force || !st.data;
  return req('GET', '/sell')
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
      if (SELL !== st || !S || groupOf(S.route.page)?.id !== 'sell') return;
      if (show) render();
      else safeRender();
    });
}
function sellLoadInvoices(force) {
  const st = sellState(),
    v = st.inv;
  if (!force && (v.loading || Date.now() - v.at < SELL_FRESH_MS)) return;
  const ask = ++v.ask;
  v.loading = true;
  req('GET', '/sell/sales?' + new URLSearchParams({ branch: v.branch, q: v.q, from: v.from, to: v.to }))
    .then((d) => {
      if (ask === v.ask) Object.assign(v, { data: d, error: '' });
    })
    .catch((e) => {
      if (ask === v.ask) v.error = e.message;
    })
    .finally(() => {
      if (ask !== v.ask) return; // a newer search is on its way
      v.loading = false;
      v.at = Date.now();
      if (SELL === st && S && S.route.page === 'sellInvoices' && !S.modal) render();
    });
}

const inr = (a) => money(a, 'INR');
const sellItem = (id) => SELL.data.items.find((i) => i.id === id);
const sellStock = (i, b) => i.stock[b] || 0;
const sellStockBadge = (i, b) => {
  const n = sellStock(i, b);
  return n <= 0
    ? bdg('Out of stock', 'crit')
    : n <= i.reorder
      ? bdg(n + ' left · low', 'warn')
      : bdg(n + ' in stock', 'ok');
};
const sellBranchId = () => {
  const l = SELL.data.branches;
  return (l.find((b) => b.id === SELL.branch) || l.find((b) => b.id === me().branch) || l[0] || {}).id;
};
/** GST of an item (CGST % + SGST %, set by the System Administrator); null while it is not set. */
const sellTax = (i) => (i && i.cgstPct != null && i.sgstPct != null ? { c: +i.cgstPct, s: +i.sgstPct } : null);
const sellGstLabel = (i) => {
  const t = sellTax(i);
  return t ? r2(t.c + t.s) + '% GST' : 'GST not set';
};
/** Same arithmetic as the server (src/domain/item-sales.ts), which checks the total again: tax per line, each
 *  item at its own CGST and SGST rate. `one` is the rate pair when every line has the same one. */
function sellTotals(rows) {
  const t = { taxable: 0, cgst: 0, sgst: 0, total: 0, one: null },
    seen = new Set();
  rows.forEach((r) => {
    const taxable = r2(r.qty * r.rate),
      cg = r2((taxable * r.cgstPct) / 100),
      sg = r2((taxable * r.sgstPct) / 100);
    t.taxable = r2(t.taxable + taxable);
    t.cgst = r2(t.cgst + cg);
    t.sgst = r2(t.sgst + sg);
    t.total = r2(t.total + r2(taxable + cg + sg));
    seen.add(r.cgstPct + '|' + r.sgstPct);
  });
  if (seen.size === 1 && rows.length) t.one = { c: rows[0].cgstPct, s: rows[0].sgstPct };
  return t;
}
const sellCart = () =>
  SELL.sale.cart
    .filter((c) => sellItem(c.id)?.active && sellTax(sellItem(c.id)))
    .map((c) => {
      const i = sellItem(c.id);
      return { ...c, rate: i.price, cgstPct: +i.cgstPct, sgstPct: +i.sgstPct };
    });
/** Any change makes it a new checkout; pressing the button again without a change repeats the same one. */
const sellTouch = () => {
  SELL.sale.key = '';
  SELL.sale.err = '';
};

/** The page when there is nothing to show yet; '' when the data is there. */
function sellGate(title) {
  const st = sellState();
  sellLoad();
  if (!st.data)
    return (
      ph(title, '') + card('', st.error ? emptyBox('Could not load the items', st.error) : emptyBox('Loading…', ''))
    );
  if (!st.data.branches.length)
    return (
      ph(title, '') +
      card(
        '',
        emptyBox(
          'No branch that sells items',
          'Item Sell works at INR branches that are not closed. You have none in your branch access.',
        ),
      )
    );
  return '';
}
const sellBranchPick = (chg, cur, all) => {
  const l = SELL.data.branches;
  if (l.length < 2) return `<span class="badge info">${esc(l[0].name)}</span>`;
  return `<select data-change="${chg}" aria-label="Branch">${all ? '<option value="">All branches</option>' : ''}${l.map((b) => `<option value="${b.id}"${b.id === cur ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}</select>`;
};

/* ---------- Sell ---------- */
PAGES.itemSell = () => {
  const gate = sellGate('Item Sell');
  if (gate) return gate;
  const st = SELL,
    b = sellBranchId(),
    q = st.q.trim().toLowerCase();
  const active = st.data.items.filter((i) => i.active),
    cats = [...new Set(active.map((i) => i.cat))];
  const list = active.filter(
    (i) => (!st.cat || i.cat === st.cat) && (!q || (i.name + ' ' + i.sku).toLowerCase().includes(q)),
  );
  const inCart = (id) => (st.sale.cart.find((c) => c.id === id) || {}).qty || 0;
  const grid = list.length
    ? `<div class="sgrid">${list
        .map(
          (i) =>
            `<button type="button" class="sitem" data-act="sellAdd" data-id="${i.id}"${sellStock(i, b) - inCart(i.id) <= 0 || !sellTax(i) ? ' disabled' : ''}><span class="sn">${esc(i.name)}</span><span class="mono faint xs">${esc(i.sku)}</span><span class="sp2"><b class="num">${inr(i.price)}</b><span class="xs faint">${sellTax(i) ? '+ ' + sellGstLabel(i) : ''}</span></span><span>${sellTax(i) ? sellStockBadge(i, b) : bdg('GST not set – cannot be sold yet', 'warn')}${inCart(i.id) ? ' ' + bdg(inCart(i.id) + ' in cart', 'info') : ''}</span></button>`,
        )
        .join('')}</div>`
    : active.length
      ? emptyBox('No items found', 'Try another search or category.')
      : emptyBox(
          'No items yet',
          can('inventory', 'C') ? 'Add the items you sell under Inventory.' : 'Items are added under Inventory.',
        );
  const chip = (c, l) =>
    `<a class="chip${st.cat === c ? ' on' : ''}" tabindex="0" data-act="sellCat" data-c="${esc(c)}">${esc(l)}</a>`;
  const problem = st.data.branches.find((x) => x.id === b).problem;
  return (
    ph(
      'Item Sell',
      `Sell items from ${esc(branchName(b))} stock · each item's GST (CGST + SGST) is added to its price`,
      sellBranchPick('sellBranch', b),
    ) +
    (problem ? `<div class="banner">${ic('alert')}<span>Sales are blocked: ${esc(problem)}</span></div>` : '') +
    `<div class="sellwrap"><div class="card"><div class="tb"><input type="search" id="sellq" data-input="sellQ" placeholder="Search item name or SKU" value="${esc(st.q)}" aria-label="Search items"><span class="chips">${chip('', 'All')}${cats.map((c) => chip(c, c)).join('')}</span></div><div class="bd">${grid}</div></div>${sellCartCard(b, !!problem)}</div>`
  );
};
function sellCartCard(b, blocked) {
  const u = SELL.sale,
    rows = sellCart(),
    t = sellTotals(rows);
  const lines = rows
    .map((r) => {
      const i = sellItem(r.id),
        left = sellStock(i, b);
      return `<div class="cline"><div><b>${esc(i.name)}</b><div class="xs faint">${inr(i.price)} each · HSN ${esc(i.hsn)} · ${sellGstLabel(i)}</div></div><div class="qty"><button class="btn sm" data-act="sellQty" data-id="${i.id}" data-d="-1" aria-label="One less ${esc(i.name)}">−</button><input type="number" min="1" max="${left}" step="1" id="sq_${i.id}" value="${r.qty}" data-change="sellQtySet" data-id="${i.id}" aria-label="Quantity of ${esc(i.name)}"><button class="btn sm" data-act="sellQty" data-id="${i.id}" data-d="1" aria-label="One more ${esc(i.name)}"${r.qty >= left ? ' disabled' : ''}>+</button></div><div class="num cam">${inr(r2(r.qty * i.price))}</div><button class="iconbtn" data-act="sellDel" data-id="${i.id}" aria-label="Remove ${esc(i.name)}">${ic('x')}</button></div>`;
    })
    .join('');
  const students = S.students.filter((s) => s.branch === b || S.enr.some((e) => e.stu === s.id && e.branch === b));
  const seg = (k, l) =>
    `<a class="${u.ctype === k ? 'on' : ''}" tabindex="0" data-act="sellCust" data-t="${k}">${l}</a>`;
  const form = `<div class="ctot"><div><span>Taxable value</span><b class="num">${inr(t.taxable)}</b></div><div><span>CGST${t.one ? ' @ ' + t.one.c + '%' : ''}</span><b class="num">${inr(t.cgst)}</b></div><div><span>SGST${t.one ? ' @ ' + t.one.s + '%' : ''}</span><b class="num">${inr(t.sgst)}</b></div><div class="gt"><span>Total payable</span><b class="num">${inr(t.total)}</b></div></div>
    <div class="sec">Customer</div><div class="seg" style="margin-bottom:10px">${seg('walkin', 'Walk-in')}${seg('student', 'Existing student')}</div>
    <div class="fgrid">${u.ctype === 'student' ? F('Student', 'stu', { id: 'sell_stu', full: 1, opts: students.map((s) => [s.id, s.first + ' ' + s.last + ' · ' + s.id]), blank: 'Select student', v: u.stu, chg: 'sellStu' }) : ''}${F('Customer name', 'name', { id: 'sell_name', v: u.name, inp: 'sellField', req: 1, ph: 'Name on the invoice' })}${F('Phone', 'phone', { id: 'sell_phone', v: u.phone, inp: 'sellField', ph: 'Optional' })}</div>
    <div class="sec">Payment</div><div class="fgrid">${F('Method', 'method', { id: 'sell_method', opts: S.cfg.pm, v: u.method, chg: 'sellMethod' })}${u.method === 'Cash' ? '' : F('Reference', 'ref', { id: 'sell_ref', v: u.ref, inp: 'sellField', req: 1, ph: 'Transaction / UPI / card reference' })}</div>`;
  return card(
    'Cart',
    (rows.length ? lines + form : emptyBox('Cart is empty', 'Select items to add them.')) +
      (u.err
        ? `<div class="banner" role="alert" style="background:var(--crit-bg);color:var(--crit);margin:12px 0 0">${ic('alert')}<span>${esc(u.err)}</span></div>`
        : '') +
      `<div class="row" style="margin-top:14px"><button class="btn primary" data-act="sellDone"${!rows.length || blocked || SELL.busy ? ' disabled' : ''}>${SELL.busy ? 'Saving…' : ic('file') + ' Complete sale & generate invoice'}</button>${rows.length ? `<button class="btn" data-act="sellClear"${SELL.busy ? ' disabled' : ''}>Clear cart</button>` : ''}</div>`,
  );
}
function sellSetQty(id, n) {
  const u = SELL.sale,
    c = u.cart.find((x) => x.id === id),
    left = sellStock(sellItem(id), sellBranchId());
  if (!c || SELL.busy) return;
  if (n > left) toast('Only ' + left + ' in stock', 'warn');
  c.qty = Math.min(n, left);
  if (!(c.qty >= 1)) u.cart = u.cart.filter((x) => x !== c);
  sellTouch();
  render();
}
Object.assign(ACT, {
  sellAdd(d) {
    if (SELL.busy || !sellTax(sellItem(d.id))) return;
    let c = SELL.sale.cart.find((x) => x.id === d.id);
    if (!c) SELL.sale.cart.push((c = { id: d.id, qty: 0 }));
    sellSetQty(d.id, c.qty + 1);
  },
  sellQty: (d) => sellSetQty(d.id, SELL.sale.cart.find((x) => x.id === d.id).qty + +d.d),
  sellDel: (d) => sellSetQty(d.id, 0),
  sellClear() {
    SELL.sale = emptySale();
    render();
  },
  sellCat(d) {
    SELL.cat = d.c;
    render();
  },
  sellCust(d) {
    Object.assign(SELL.sale, { ctype: d.t, stu: '', name: '', phone: '' });
    sellTouch();
    render();
  },
  sellDone() {
    const st = SELL,
      u = st.sale,
      rows = sellCart();
    if (st.busy || !rows.length) return;
    const fail = (m) => {
      u.err = m;
      render();
    };
    if (u.ctype === 'student' && !u.stu) return fail('Select the student, or switch to Walk-in.');
    if (!u.name.trim()) return fail('Enter the customer name for the invoice.');
    if (u.method !== 'Cash' && !u.ref.trim()) return fail('A payment reference is required for ' + u.method + '.');
    u.key = u.key || crypto.randomUUID();
    u.err = '';
    st.busy = true;
    render();
    req('POST', '/sell/sales', {
      key: u.key,
      branch: sellBranchId(),
      lines: rows.map((r) => ({ id: r.id, qty: r.qty })),
      customer: { name: u.name, phone: u.phone, student: u.ctype === 'student' ? u.stu : '' },
      method: u.method,
      ref: u.ref,
      total: sellTotals(rows).total,
    })
      .then((r) => {
        st.sale = emptySale();
        st.inv.at = 0;
        st.busy = false;
        if (SELL !== st || !S) return;
        openModal('sellInvoice', { sale: r.sale, fresh: true, noFocus: true });
        toast('Sale completed – invoice ' + r.sale.no, 'ok');
      })
      .catch((e) => {
        u.err = e.status
          ? e.message
          : 'No answer from the server. Press the button again – the same sale is never recorded twice.';
      })
      .finally(() => {
        st.busy = false;
        if (SELL === st && S) sellLoad(true);
      });
  },
  sellNew() {
    S.modal = null;
    go('itemSell');
  },
  sellOpen(d) {
    openModal('sellInvoice', { sale: SELL.inv.data.sales.find((s) => s.id === d.id), noFocus: true });
  },
  sellCopy() {
    const s = S.modal.sale,
      n = (v) => v.toFixed(2);
    const text = [
      'TAX INVOICE ' + s.no,
      'Lab of Future – ' + s.seller.name + ' · GSTIN ' + s.seller.gstin,
      'Date: ' + sellWhen(s.at),
      'Billed to: ' + s.cust.name + (s.cust.phone ? ' (' + s.cust.phone + ')' : ''),
      '',
      ...s.lines.map((l) =>
        [l.name, 'HSN ' + l.hsn, l.qty + ' x ' + n(l.rate), 'CGST ' + n(l.cgst), 'SGST ' + n(l.sgst), n(l.amt)].join(
          ' | ',
        ),
      ),
      '',
      'Taxable value: ' + n(s.taxable),
      'CGST: ' + n(s.cgst),
      'SGST: ' + n(s.sgst),
      'Total: INR ' + n(s.total),
      'Paid by ' + s.method + (s.ref ? ' (' + s.ref + ')' : ''),
    ].join('\n');
    navigator.clipboard.writeText(text).then(
      () => toast('Invoice details copied', 'ok'),
      () => toast('Copying is blocked by the browser', 'warn'),
    );
  },
  // Invoice or receipt PDF – the same layout as the fee invoice and receipt
  sellPdf(d) {
    const kind = d.kind === 'receipt' ? 'receipt' : 'invoice';
    fetch(API + '/sell/sales/' + encodeURIComponent(d.id) + '/' + kind + '.pdf', { credentials: 'same-origin' })
      .then((r) =>
        r.ok
          ? r.blob().then((b) => ({
              b,
              name: ((r.headers.get('content-disposition') || '').match(/filename="([^"]+)"/) || [])[1] || kind + '.pdf',
            }))
          : r
              .json()
              .catch(() => ({}))
              .then((j) => Promise.reject(new Error(j.error || 'Could not create the PDF'))),
      )
      .then(({ b, name }) => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(b);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          URL.revokeObjectURL(a.href);
          a.remove();
        }, 1000);
      })
      .catch((e) => toast(e.message || 'Could not create the PDF', 'err'));
  },
  // Printable receipt and invoice (browser Print / Save as PDF), like Payments → Generate receipt
  sellPrint(d) {
    const w = window.open('', '_blank');
    fetch(API + '/sell/sales/' + encodeURIComponent(d.id) + '/receipt', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error('Could not open the receipt'))))
      .then((html) => {
        const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
        if (w) w.location = url;
        else location.href = url;
      })
      .catch((e) => {
        if (w) w.close();
        toast(e.message, 'err');
      });
  },
  sellDocTab(d) {
    if (!S.modal || S.modal.t !== 'sellInvoice') return;
    S.modal.tab = d.t;
    render();
  },
});
Object.assign(INP, {
  sellQ(el) {
    SELL.q = el.value;
    render();
  },
  sellField(el) {
    SELL.sale[el.name] = el.value;
    sellTouch();
  },
});
Object.assign(CHG, {
  sellBranch(el) {
    if (SELL.sale.cart.length) toast('Cart cleared – stock is held per branch', 'warn');
    SELL.branch = el.value;
    SELL.sale = emptySale();
    render();
  },
  sellQtySet: (el) => sellSetQty(el.dataset.id, Math.floor(+el.value || 0)),
  sellStu(el) {
    const s = stuById(el.value);
    Object.assign(SELL.sale, {
      stu: el.value,
      name: s ? s.first + ' ' + s.last : '',
      phone: s?.parents?.[0]?.mobile || '',
    });
    sellTouch();
    render();
  },
  sellMethod(el) {
    SELL.sale.method = el.value;
    sellTouch();
    render();
  },
});

/* ---------- Invoice ---------- */
const sellWhen = (iso) =>
  new Date(iso).toLocaleString('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
/** The sale window: the invoice and the receipt exactly as the fee invoice and fee receipt look (made on the server). */
function sellDocsLoad(m) {
  if (m.docs || m.loading) return;
  m.loading = true;
  req('GET', '/sell/sales/' + encodeURIComponent(m.sale.id) + '/docs')
    .then((r) => {
      m.docs = r;
    })
    .catch((e) => {
      m.docsErr = e.message;
    })
    .finally(() => {
      m.loading = false;
      if (S && S.modal === m) render();
    });
}
MODALS.sellInvoice = (m) => {
  const s = m.sale,
    tab = m.tab === 'receipt' ? 'receipt' : 'invoice';
  sellDocsLoad(m);
  const t = (k, l) => `<a class="${tab === k ? 'on' : ''}" tabindex="0" data-act="sellDocTab" data-t="${k}">${l}</a>`;
  const doc = m.docs
    ? `<div class="selldoc">${m.docs[tab]}</div>`
    : m.docsErr
      ? emptyBox('Could not load the ' + tab, m.docsErr)
      : emptyBox('Loading…', '');
  return {
    title: 'Invoice ' + s.no,
    size: 'lg',
    foot: `<button class="btn" data-act="closeModal">Close</button>${m.fresh ? '<button class="btn" data-act="sellNew">New sale</button>' : ''}<button class="btn" data-act="sellCopy">Copy details</button><button class="btn" data-act="sellPrint" data-id="${esc(s.id)}">${ic('file')} Print</button><button class="btn" data-act="sellPdf" data-id="${esc(s.id)}" data-kind="receipt">${ic('download')} Receipt PDF</button><button class="btn primary" data-act="sellPdf" data-id="${esc(s.id)}" data-kind="invoice">${ic('download')} Invoice PDF</button>`,
    body: `<div class="seg" style="margin-bottom:12px">${t('invoice', 'Tax invoice')}${t('receipt', 'Receipt')}</div>${doc}`,
  };
};

/* ---------- Invoices ---------- */
PAGES.sellInvoices = () => {
  const gate = sellGate('Item Sell – Invoices');
  if (gate) return gate;
  sellLoadInvoices();
  const v = SELL.inv,
    d = v.data;
  const act = `${sellBranchPick('sellInvBranch', v.branch, true)}<input class="fi" type="search" id="sellinvq" data-input="sellInvQ" placeholder="Search invoice, customer, phone" value="${esc(v.q)}" style="min-width:230px" aria-label="Search invoices">${['from', 'to'].map((k) => `<label class="row sm muted">${k === 'from' ? 'From' : 'To'} <input class="fi" type="date" id="sellinv_${k}" name="${k}" value="${v[k]}" data-change="sellInvDay"></label>`).join('')}${can('item_sales', 'C') ? `<button class="btn primary" data-act="go" data-page="itemSell">${ic('plus')} New sale</button>` : ''}`;
  const head = ph('Item Sell – Invoices', 'GST invoices issued for item sales', act);
  if (!d) return head + card('', v.error ? emptyBox('Could not load the invoices', v.error) : emptyBox('Loading…', ''));
  const sum = (l, x) => `<div class="it"><small>${l}</small><b class="num">${x}</b></div>`;
  return (
    head +
    (v.error ? `<div class="banner">${ic('alert')}<span>Could not refresh: ${esc(v.error)}</span></div>` : '') +
    `<div class="sum">${sum('Invoices', d.count)}${sum('Taxable value', inr(d.taxable))}${sum('GST (CGST + SGST)', inr(d.gst))}${sum('Total sales', inr(d.total))}</div>` +
    card(
      '',
      table(
        'sinv',
        [
          {
            h: 'Invoice',
            f: (s) => `<a data-act="sellOpen" data-id="${esc(s.id)}" tabindex="0" class="mono">${esc(s.no)}</a>`,
            s: (s) => s.no,
          },
          { h: 'Date', f: (s) => sellWhen(s.at), s: (s) => s.at },
          {
            h: 'Customer',
            f: (s) => esc(s.cust.name) + (s.cust.stu ? ` <span class="mono faint xs">${esc(s.cust.stu)}</span>` : ''),
            s: (s) => s.cust.name,
          },
          { h: 'Branch', f: (s) => esc(branchName(s.branch)) },
          { h: 'Items', f: (s) => s.lines.reduce((a, l) => a + l.qty, 0), r: 1 },
          { h: 'Taxable', f: (s) => inr(s.taxable), r: 1, s: (s) => s.taxable },
          { h: 'GST', f: (s) => inr(r2(s.cgst + s.sgst)), r: 1 },
          { h: 'Total', f: (s) => `<b>${inr(s.total)}</b>`, r: 1, s: (s) => s.total },
          { h: 'Method', f: (s) => esc(s.method) },
          { h: '', f: (s) => `<button class="btn sm" data-act="sellOpen" data-id="${esc(s.id)}">View</button>` },
        ],
        d.sales,
        {
          ps: 12,
          flt: 0, // filtered on the server
          et: v.q || v.from || v.to ? 'No invoices match' : 'No invoices yet',
          ed: v.q || v.from || v.to ? 'Try another search or date.' : 'Completed sales appear here.',
        },
      ) +
        (d.count > d.sales.length
          ? `<p class="muted xs" style="padding:0 14px">The newest ${d.sales.length} are listed; the totals cover all ${d.count}. Search to find older ones.</p>`
          : ''),
      { np: 1 },
    )
  );
};
let sellInvTimer = 0;
INP.sellInvQ = (el) => {
  SELL.inv.q = el.value;
  clearTimeout(sellInvTimer);
  sellInvTimer = setTimeout(() => {
    if (!S) return;
    if (S.tbl.sinv) S.tbl.sinv.page = 1;
    sellLoadInvoices(true);
  }, 300);
};
CHG.sellInvDay = (el) => {
  if (el.value && el.value < '2000') return; // the year is still being typed
  SELL.inv[el.name] = el.value;
  if (S.tbl.sinv) S.tbl.sinv.page = 1;
  sellLoadInvoices(true);
};
CHG.sellInvBranch = (el) => {
  SELL.inv.branch = el.value;
  if (S.tbl.sinv) S.tbl.sinv.page = 1;
  sellLoadInvoices(true);
};

/* ---------- Inventory ---------- */
PAGES.sellInventory = () => {
  const gate = sellGate('Item Sell – Inventory');
  if (gate) return gate;
  const st = SELL,
    b = sellBranchId(),
    q = st.stockQ.trim().toLowerCase(),
    edit = can('inventory', 'E'),
    del = can('inventory', 'D');
  const items = st.data.items.filter((i) => !q || (i.name + ' ' + i.sku + ' ' + i.cat).toLowerCase().includes(q));
  const on = st.data.items.filter((i) => i.active),
    low = on.filter((i) => sellStock(i, b) <= i.reorder).length,
    units = on.reduce((a, i) => a + sellStock(i, b), 0),
    value = on.reduce((a, i) => a + sellStock(i, b) * i.price, 0);
  const act = `${sellBranchPick('sellBranch', b)}<input class="fi" type="search" id="sellstkq" data-input="sellStockQ" placeholder="Search item, SKU, category" value="${esc(st.stockQ)}" style="min-width:220px" aria-label="Search inventory">${can('configuration', 'E') ? `<button class="btn" data-act="mBranch" data-id="${b}" title="GSTIN and address printed on the invoice">Invoice details</button>` : ''}${can('inventory', 'C') ? `<button class="btn primary" data-act="sellItem">${ic('plus')} Add item</button>` : ''}`;
  const sum = (l, x, c) =>
    `<div class="it"><small>${l}</small><b class="num"${c ? ` style="color:${c}"` : ''}>${x}</b></div>`;
  return (
    ph('Item Sell – Inventory', 'Stock of items for sale at ' + esc(branchName(b)), act) +
    `<div class="sum">${sum('Active items', on.length)}${sum('Units in stock', units)}${sum('Stock value (excl. GST)', inr(value))}${sum('Low or out of stock', low, low ? 'var(--crit)' : '')}</div>` +
    card(
      '',
      table(
        'stk',
        [
          { h: 'SKU', f: (i) => `<span class="mono" style="white-space:nowrap">${esc(i.sku)}</span>`, s: (i) => i.sku },
          { h: 'Item', f: (i) => esc(i.name) + (i.active ? '' : ' ' + bdg('Inactive', '')), s: (i) => i.name },
          { h: 'Category', f: (i) => esc(i.cat), s: (i) => i.cat },
          { h: 'HSN', f: (i) => `<span class="mono">${esc(i.hsn)}</span>` },
          { h: 'Price (excl. GST)', f: (i) => inr(i.price), r: 1, s: (i) => i.price },
          {
            h: 'GST',
            f: (i) => {
              const t = sellTax(i);
              return t
                ? `<span style="white-space:nowrap">CGST ${t.c}% + SGST ${t.s}%</span>`
                : bdg('Not set', 'warn');
            },
            s: (i) => (sellTax(i) ? sellTax(i).c + sellTax(i).s : -1),
          },
          {
            h: 'Price incl. GST',
            f: (i) =>
              sellTax(i)
                ? `<span class="muted">${inr(sellTotals([{ qty: 1, rate: i.price, cgstPct: +i.cgstPct, sgstPct: +i.sgstPct }]).total)}</span>`
                : '—',
            r: 1,
          },
          { h: 'Stock', f: (i) => sellStock(i, b), r: 1, s: (i) => sellStock(i, b) },
          { h: 'Reorder at', f: (i) => i.reorder, r: 1 },
          { h: 'Status', f: (i) => (i.active ? sellStockBadge(i, b) : '') },
          {
            h: '',
            f: (i) =>
              edit
                ? `<span class="row" style="justify-content:flex-end;flex-wrap:nowrap"><button class="btn sm" data-act="sellStockAdj" data-id="${i.id}">Adjust stock</button><button class="btn sm" data-act="sellItem" data-id="${i.id}">Edit</button>${del ? `<button class="btn sm danger" data-act="sellItemDel" data-id="${i.id}">Delete</button>` : ''}</span>`
                : '',
          },
        ],
        items,
        { ps: 14, q: 0, et: 'No items', ed: q ? 'No items match your search.' : 'Add the items this branch sells.' },
      ),
      { np: 1 },
    )
  );
};
INP.sellStockQ = (el) => {
  SELL.stockQ = el.value;
  if (S.tbl.stk) S.tbl.stk.page = 1;
  render();
};
ACT.sellItem = (d) => openModal('sellItem', { id: d.id });
ACT.sellStockAdj = (d) => openModal('sellStock', { id: d.id });
ACT.sellItemDel = (d) => {
  const i = sellItem(d.id);
  confirmBox(
    'Delete item',
    'Delete <b>' +
      esc(i.name) +
      '</b> (' +
      esc(i.sku) +
      ') and its stock at every branch? This cannot be undone. Invoices already issued are not affected. To stop selling it but keep it, choose Edit → Inactive instead.',
    'sellItemDel',
    i.id,
    'Delete item',
    true,
  );
};
CONFIRM.sellItemDel = (id) =>
  req('DELETE', '/sell/items/' + encodeURIComponent(id))
    .then(() => {
      SELL.sale.cart = SELL.sale.cart.filter((c) => c.id !== id);
      toast('Item deleted', 'ok');
    })
    .catch((e) => toast(e.message, 'err'))
    .finally(() => S && sellLoad(true));
/** Saves a form on the server; a problem with one field is shown at that field. */
function sellSave(form, method, path, body, done) {
  const btn = document.querySelector('.modal button[type=submit]');
  if (btn) btn.disabled = true;
  req(method, path, body)
    .then((r) => {
      closeModal();
      toast(done(r), 'ok');
      return sellLoad(true);
    })
    .catch((e) => {
      const field = e.body?.details?.field;
      if (btn) btn.disabled = false;
      if (field && form.querySelector(`[data-f="${field}"]`)) setErr(form, field, e.message);
      else toast(e.message, 'err');
    });
}
const sellTaxAdmin = () => me()?.role === SELL.data.taxRole;
/** CGST % and SGST % of an item: only the System Administrator enters them; others see them read-only. */
function sellTaxFields(i) {
  const admin = sellTaxAdmin(),
    help = admin ? 'Percent, e.g. 9 (0 for exempt items)' : 'Set by the System Administrator';
  const o = (v) => ({ t: 'number', min: 0, max: 50, step: '0.001', v: v ?? '', req: admin ? 1 : 0, dis: admin ? 0 : 1, help });
  return F('CGST %', 'cgstPct', o(i?.cgstPct)) + F('SGST %', 'sgstPct', o(i?.sgstPct));
}
MODALS.sellItem = (m) => {
  const i = m.id ? sellItem(m.id) : null;
  const last = i
    ? F('Status', 'active', {
        opts: [
          ['1', 'Active – can be sold'],
          ['0', 'Inactive – hidden from sales'],
        ],
        v: i.active ? '1' : '0',
      })
    : SELL.data.branches
        .map((b) => F('Opening stock – ' + b.name, 'open_' + b.id, { t: 'number', min: 0, step: '1', v: 0 }))
        .join('');
  return {
    title: i ? 'Edit item – ' + i.sku : 'Add item',
    form: 'sellItem',
    ok: i ? 'Save item' : 'Add item',
    body: `<input type="hidden" name="id" value="${i ? i.id : ''}"><div class="fgrid">${F('Item name', 'name', { v: i?.name, req: 1, full: 1 })}${F('SKU', 'sku', { v: i?.sku, req: 1, help: 'Unique code, e.g. KIT-ROB-03' })}${F('Category', 'cat', { opts: SELL.data.cats, v: i?.cat })}${F('HSN code', 'hsn', { v: i?.hsn, req: 1, help: '4, 6 or 8 digits' })}${F('Price excl. GST (₹)', 'price', { t: 'number', min: 0.01, step: '0.01', v: i?.price, req: 1, help: 'CGST and SGST are added at the sale' })}${sellTaxFields(i)}${F('Reorder level', 'reorder', { t: 'number', min: 0, step: '1', v: i ? i.reorder : 5 })}${last}</div>${i ? '<p class="muted xs">Name, price, GST and status apply to every branch. Invoices already issued do not change.</p>' : ''}${sellTaxAdmin() ? '' : '<p class="muted xs">Only the System Administrator sets the CGST and SGST of an item. Until then the item cannot be sold.</p>'}`,
  };
};
SUB.sellItem = (d, f) => {
  const admin = sellTaxAdmin();
  if (!need(f, d, ['name', 'sku', 'hsn', 'price'].concat(admin ? ['cgstPct', 'sgstPct'] : []))) return;
  const item = { name: d.name, sku: d.sku, cat: d.cat, hsn: d.hsn, price: d.price, reorder: d.reorder };
  if (admin) Object.assign(item, { cgstPct: d.cgstPct, sgstPct: d.sgstPct });
  if (d.id)
    sellSave(
      f,
      'PUT',
      '/sell/items/' + encodeURIComponent(d.id),
      { ...item, active: d.active !== '0' },
      () => 'Item updated',
    );
  else {
    item.open = Object.fromEntries(SELL.data.branches.map((b) => [b.id, d['open_' + b.id]]));
    sellSave(f, 'POST', '/sell/items', item, () => 'Item added to the inventory');
  }
};
MODALS.sellStock = (m) => {
  const i = sellItem(m.id),
    b = sellBranchId();
  return {
    title: 'Adjust stock – ' + i.name,
    size: 'sm2',
    form: 'sellStock',
    ok: 'Update stock',
    body: `<input type="hidden" name="id" value="${i.id}"><input type="hidden" name="branch" value="${b}"><p class="sm">Current stock at ${esc(branchName(b))}: <b>${sellStock(i, b)}</b></p><div class="fgrid">${F(
      'Action',
      'kind',
      {
        opts: [
          ['add', 'Add stock (received)'],
          ['sub', 'Reduce stock (damaged / lost)'],
        ],
      },
    )}${F('Quantity', 'qty', { t: 'number', min: 1, step: '1', req: 1, v: 1 })}${F('Note', 'note', { ph: 'e.g. Supplier delivery, damaged units', full: 1 })}</div>`,
  };
};
SUB.sellStock = (d, f) => {
  if (!need(f, d, ['qty'])) return;
  const name = sellItem(d.id).name;
  sellSave(
    f,
    'POST',
    '/sell/items/' + encodeURIComponent(d.id) + '/stock',
    { branch: d.branch, kind: d.kind, qty: d.qty, note: d.note },
    (r) => 'Stock updated – ' + name + ': ' + r.qty,
  );
};
