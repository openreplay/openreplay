import { DateTime } from 'luxon';

/** the presets; a custom window is 2 to 14 days, as the API takes */
export const RETENTION_DAYS = [7, 14] as const;
export const MIN_RETENTION_DAYS = 2;
export const MAX_RETENTION_DAYS = 14;

// calendar days in the app's timezone (luxon defaultZone): a clock change
// must not move a cohort
export const startOfDay = (ms: number) =>
  DateTime.fromMillis(ms).startOf('day').toMillis();
export const addDays = (ms: number, n: number) =>
  DateTime.fromMillis(ms).plus({ days: n }).toMillis();
/** `weekend`: the two days picked in Preferences, as `getDay()` numbers (Sunday 0) */
export const isWeekend = (ms: number, weekend: readonly number[]) =>
  weekend.includes(DateTime.fromMillis(ms).weekday % 7);
/** An API date ("2026-11-26", a UTC day) as that calendar day's midnight here */
export const dayOf = (date: string) =>
  DateTime.fromISO(date).startOf('day').toMillis();
/** The UTC midnight of the calendar day `ms` falls on here: the API counts UTC days */
export const utcDayOf = (ms: number) =>
  DateTime.fromISO(DateTime.fromMillis(ms).toISODate()!, {
    zone: 'utc',
  }).toMillis();
/** A week ago: the latest start whose seven days are all known. */
export const defaultFirstSeen = () => addDays(startOfDay(Date.now()), -7);

/** "Nov 25" */
export const dayName = (ms: number) =>
  DateTime.fromMillis(ms).toFormat('LLL d');
/** "Tue, Nov 25" */
export const weekdayName = (ms: number) =>
  DateTime.fromMillis(ms).toFormat('ccc, LLL d');

/** identified users and anonymous ones never overlap: a count is both */
const both = (a: unknown, b: unknown) =>
  a == null && b == null ? null : (Number(a) || 0) + (Number(b) || 0);

/** A row: the users of one day (active that day, or for the line everyone
    seen in the window), and how many of them came back on each later day. */
export class RetentionCohort {
  date = 0;
  users = 0;
  /** `back[d]` users back on day `d` itself, `back[0]` is everyone; `null` is
      a day that has not happened, a missing index is past the window */
  back: (number | null)[] = [];
  /** the line: `eligible[d]` users whose day `d` has come, what `back[d]` is a
      share of; a missing index is all the users */
  eligible: (number | null)[] = [];

  /** `{ usersCount, uuidUsersCount, days, uuidDays }`, `days[i]` back on day
      i + 1, followed for `follow` days from `date`; the line has `eligible` and
      `uuidEligible` too */
  fromJSON(json: any, date: number, follow: number) {
    const today = startOfDay(Date.now());
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
    const days = list(json.days);
    const uuidDays = list(json.uuidDays);
    this.date = date;
    this.users = both(json.usersCount, json.uuidUsersCount) ?? 0;
    this.back = [this.users];
    this.eligible = [this.users];
    const eligible = list(json.eligible);
    const uuidEligible = list(json.uuidEligible);
    // past what the API followed ends the row; `null` is a day not over yet
    const end = Math.min(follow, Math.max(days.length, uuidDays.length));
    for (let k = 1; k <= end; k++) {
      const n = both(days[k - 1], uuidDays[k - 1]);
      this.back.push(n == null || addDays(date, k) > today ? null : n);
      this.eligible.push(both(eligible[k - 1], uuidEligible[k - 1]));
    }
    return this;
  }

  /** 0..100, `null` for a day that has not happened, `undefined` past the window */
  share(day: number): number | null | undefined {
    const n = this.back[day];
    if (n === undefined || n === null) return n;
    const of = this.eligible[day] ?? this.users;
    return of ? (n / of) * 100 : 0;
  }
}

export default class Retention {
  /** the first day the window starts on */
  start = 0;
  days: number = 7;
  /** the cohorts view: one per day from the start up to today; the line: one,
      everyone seen in the window pooled on their own first day */
  cohorts: RetentionCohort[] = [];

  /** `{ series: { [name]: rows or the line } }`: the card's one series,
      followed `days` days from `start`, the API's longer window cut to it */
  fromJSON(json: any, { series, start, days }: RetentionQuery) {
    const bySeries = json?.series ?? {};
    const found =
      (series ? bySeries[series] : undefined) ?? Object.values(bySeries)[0];
    const today = startOfDay(Date.now());
    this.start = start;
    this.days = days;
    if (found && !Array.isArray(found)) {
      const line = new RetentionCohort().fromJSON(found, start, days);
      this.cohorts = line.users ? [line] : [];
      return this;
    }
    const rows: any[] = found ?? [];
    this.cohorts = rows
      .filter((r) => r?.date)
      .map((r) => {
        const date = dayOf(r.date);
        const off = Math.round(
          DateTime.fromMillis(date).diff(DateTime.fromMillis(start), 'days')
            .days,
        );
        return { r, date, off };
      })
      .filter(({ date, off }) => off >= 0 && off < days && date <= today)
      .map(({ r, date, off }) =>
        new RetentionCohort().fromJSON(r, date, days - off),
      );
    return this;
  }

  get first(): RetentionCohort | undefined {
    return this.cohorts[0];
  }

  /** the lowest and highest share past day 0, what the cohort tint is graded on */
  get range(): [number, number] {
    const all = this.cohorts.flatMap((c) =>
      c.back
        .map((_, d) => (d ? c.share(d) : null))
        .filter((v): v is number => v != null),
    );
    return all.length ? [Math.min(...all), Math.max(...all)] : [0, 0];
  }
}

export interface RetentionQuery {
  /** the card's series name, the key of its rows */
  series?: string;
  start: number;
  days: number;
}
