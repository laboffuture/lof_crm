/* What happened to each planned call of one lead (Call dashboard). Pure: no screen state, tested in test/unit. */
const CALL_GRACE_MIN = 30; // a planned call counts as overdue this long after its time
const CALL_ST = ['Connected', 'Not reached', 'Rescheduled', 'Pending', 'Overdue'];
const isCallTask = (t) => /call/i.test(t.type || '') && !isNaN(Date.parse(t.due));
/** Completed with "No answer" or "Wrong number": the outcome the counsellor chose decides, the family was not reached. */
const isUnreached = (t) => t.status === 'Done' && /no answer|wrong number/i.test(t.outcome || '');
/** Day and time in a branch's own time zone; `off` = minutes ahead of UTC. */
const callDay = (at, off) => new Date(new Date(at).getTime() + off * 6e4).toISOString().slice(0, 10);
const callTime = (at, off) => new Date(new Date(at).getTime() + off * 6e4).toISOString().slice(11, 16);
/**
 * tasks: the planned calls of one lead · tries: its call attempts { at, ok, task, outcome, … } · now: ms
 * Returns Map(task id → { st, tries, late }). An attempt belongs to one planned call: one of the same day (the one it
 * closed, else the nearest), else the call it closed. `late` holds attempts made after the planned day: that day keeps
 * its missed call.
 */
function callStatuses(tasks, tries, off, now) {
  const today = callDay(now, off),
    out = new Map(tasks.map((t) => [t.id, { st: '', tries: [], late: [] }]));
  const near = (list, at) =>
    list.slice().sort((a, b) => Math.abs(Date.parse(a.due) - at) - Math.abs(Date.parse(b.due) - at))[0];
  for (const x of tries.slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const at = Date.parse(x.at),
      day = callDay(at, off);
    // A call made after one was completed as not reached belongs to the next planned call
    const over = (t) => isUnreached(t) && x.task !== t.id && Date.parse(t.doneAt) < at;
    const same = tasks.filter((t) => callDay(t.due, off) === day && !over(t));
    // Calls logged before the link to the planned call was stored are matched by their outcome
    const closed = (t) =>
      t.status === 'Done' && (x.task ? x.task === t.id : !!x.outcome && x.outcome === t.outcome && !t.doneAt);
    const t =
      same.find((s) => x.task === s.id) ||
      near(
        same.filter((s) => s.status !== 'Cancelled'),
        at,
      ) ||
      near(same, at) ||
      near(tasks.filter(closed), at) ||
      tasks.find((s) => s.id === x.task && callDay(s.due, off) < day);
    if (t) out.get(t.id)[callDay(t.due, off) < day ? 'late' : 'tries'].push(x);
  }
  for (const t of tasks) {
    const r = out.get(t.id),
      due = callDay(t.due, off);
    const onTime = (at) => !at || callDay(at, off) <= due;
    if (isUnreached(t)) r.st = 'Not reached';
    else if (r.tries.some((x) => x.ok)) r.st = 'Connected';
    else if (t.status === 'Rescheduled' && onTime(t.resched?.at)) r.st = 'Rescheduled';
    else if (r.tries.length) r.st = 'Not reached';
    else if (t.status === 'Cancelled')
      r.st = ''; // cancelled before any attempt: not counted
    else if (t.status === 'Done' && !r.late.length && onTime(t.doneAt)) r.st = 'Connected';
    else r.st = due < today || Date.parse(t.due) + CALL_GRACE_MIN * 6e4 < now ? 'Overdue' : 'Pending';
  }
  return out;
}
