// Dates and numbers in the host's locale and time zone, which can differ from
// the iframe's own (a desktop host with its own language setting, a web host
// rendering for a user elsewhere). Unset means the browser's defaults.

let locale: string | undefined;
let timeZone: string | undefined;

export function setHostLocale(nextLocale?: string, nextTimeZone?: string) {
  locale = undefined;
  timeZone = undefined;
  // A value Intl rejects would throw on every format call.
  try {
    if (nextLocale) locale = Intl.DateTimeFormat.supportedLocalesOf([nextLocale])[0];
  } catch { /* keep the default */ }
  try {
    if (nextTimeZone) {
      new Intl.DateTimeFormat(undefined, { timeZone: nextTimeZone });
      timeZone = nextTimeZone;
    }
  } catch { /* keep the default */ }
}

export function formatNumber(n: number): string {
  return n.toLocaleString(locale);
}

/** A moment in time, shown in the host's time zone. */
export function formatMoment(ts: number | string, options: Intl.DateTimeFormatOptions): string {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString(locale, { timeZone, ...options });
}

/** A calendar day that is already final (no time zone shift), from local date parts. */
export function formatDay(year: number, month: number, day: number): string {
  return new Date(year, month - 1, day).toLocaleDateString(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

/** X-axis label for a chart point; detail follows the range, as the server's labels do. */
export function formatChartLabel(ts: number, rangeHours: number): string {
  if (rangeHours <= 48) {
    return formatMoment(ts, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  }
  if (rangeHours <= 24 * 30) return formatMoment(ts, { month: 'short', day: 'numeric' });
  return formatMoment(ts, { month: 'short', day: 'numeric', year: 'numeric' });
}
