/* Opportunity page: "Overview" and "Communication history" tabs.
 * The history tab keeps every conversation with the family in one place: the conversation log (staff write what was
 * discussed, saved with the lead's history) and all calls, WhatsApp messages and e-mails with their remarks.
 * Everything is stored on the opportunity's linked lead, so the same history shows on the lead page too. */
var OPP_TABS = [
  ['overview', 'Overview'],
  ['comms', 'Communication history'],
];
function oppCommCount(l) {
  if (!l) return 0;
  var conv = (l.events || []).filter(function (e) {
    return e.type === 'conv' && e.conv;
  }).length;
  var calls = (S.calls || []).filter(function (c) {
    return c.lead === l.id;
  }).length;
  var msgs = (S.comms || []).filter(function (c) {
    return c.lead === l.id;
  }).length;
  return conv + calls + msgs;
}
function oppCommsTab(l) {
  if (!l) return emptyBox('No linked lead', 'This opportunity has no lead, so there is no communication history.');
  return (
    (window.convCard ? window.convCard(l) : '') +
    card(
      'Calls, WhatsApp & e-mail',
      window.commTable ? window.commTable(l) : '<p class="muted">No communications yet.</p>',
      { np: 1 },
    )
  );
}
var _oppPageTabs = PAGES.opp;
PAGES.opp = function (rt) {
  var h = _oppPageTabs(rt);
  var o = oppById(rt.id);
  if (!o || !inScope(o.branch)) return h;
  // the tab bar goes right below the action buttons row (the row holds only buttons, so its first </div> closes it)
  var start = h.indexOf('<div class="row" style="margin-bottom:14px">');
  if (start < 0) return h;
  var end = h.indexOf('</div>', start);
  if (end < 0) return h;
  end += 6;
  var l = leadById(o.lead);
  var tab = S.oppTab && S.oppTab.id === o.id ? S.oppTab.k : 'overview';
  var n = oppCommCount(l);
  var items = OPP_TABS.map(function (t) {
    return t[0] === 'comms' && n ? [t[0], t[1] + ' (' + n + ')'] : t;
  });
  return (
    h.slice(0, end) +
    tabsBar(items, tab, 'oppTab', 'data-id="' + esc(o.id) + '"') +
    (tab === 'comms' ? oppCommsTab(l) : h.slice(end))
  );
};
ACT.oppTab = function (d) {
  S.oppTab = { id: d.id, k: d.k };
  render();
};
