// Date range of a list that is filtered in the database: ?from=YYYY-MM-DD&to=YYYY-MM-DD, both days included.
// Full days are used in the time zone the list shows (default Dubai). A wrong date is ignored like an empty one.
const isDay = (v: unknown): v is string =>
  typeof v === 'string' && /^20\d\d-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v));

/** `col` is a fixed column name or expression from the code, never user input. */
export function dateRange(col: string, q: { from?: string; to?: string }, hoursAhead = 4) {
  const day = `(CASE WHEN length(${col})>10 THEN date(${col},'+${Math.round(hoursAhead * 60)} minutes') ELSE ${col} END)`;
  const sql: string[] = [],
    binds: string[] = [];
  if (isDay(q.from)) {
    sql.push(`${day}>=?`);
    binds.push(q.from);
  }
  if (isDay(q.to)) {
    sql.push(`${day}<=?`);
    binds.push(q.to);
  }
  return { sql, binds };
}
