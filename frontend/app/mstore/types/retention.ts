import { DateTime } from 'luxon';

export const RETENTION_DAYS = [7, 14] as const;
export type RetentionDays = (typeof RETENTION_DAYS)[number];

// calendar days in the app's timezone (luxon defaultZone): a clock change
// must not move a cohort
export const startOfDay = (ms: number) =>
  DateTime.fromMillis(ms).startOf('day').toMillis();
export const addDays = (ms: number, n: number) =>
  DateTime.fromMillis(ms).plus({ days: n }).toMillis();
export const isWeekend = (ms: number) => DateTime.fromMillis(ms).weekday >= 6;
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

/** A row: the users of one day (active that day, or for the line first seen
    in the window), and how many of them came back on each later day. */
export class RetentionCohort {
  date = 0;
  users = 0;
  /** `back[d]` users back on day `d` itself, `back[0]` is everyone; `null` is
      a day that has not happened, a missing index is past the window */
  back: (number | null)[] = [];

  /** an API row `{ date, usersCount, days }`, `days[i]` back on day i + 1,
      followed for `follow` days */
  fromJSON(json: any, follow: number) {
    const today = startOfDay(Date.now());
    this.date = dayOf(json.date);
    this.users = Number(json.usersCount) || 0;
    const days: unknown[] = Array.isArray(json.days) ? json.days : [];
    this.back = [this.users];
    // past what the API followed ends the row; `null` is a day not over yet
    for (let k = 1; k <= Math.min(follow, days.length); k++) {
      const n = days[k - 1];
      this.back.push(
        n == null || addDays(this.date, k) > today ? null : Number(n) || 0,
      );
    }
    return this;
  }

  /** 0..100, `null` for a day that has not happened, `undefined` past the window */
  share(day: number): number | null | undefined {
    const n = this.back[day];
    if (n === undefined || n === null) return n;
    return this.users ? (n / this.users) * 100 : 0;
  }
}

export default class Retention {
  /** the first day the window starts on */
  start = 0;
  days: number = 7;
  /** one per day from the start up to today; the first is the line */
  cohorts: RetentionCohort[] = [];

  /** `{ series: { [name]: rows } }`: the card's one series, followed `days`
      days from `start`, the API's longer window cut to it */
  fromJSON(json: any, { series, start, days }: RetentionQuery) {
    const bySeries = json?.series ?? {};
    const rows: any[] =
      (series ? bySeries[series] : undefined) ??
      Object.values(bySeries)[0] ??
      [];
    const today = startOfDay(Date.now());
    this.start = start;
    this.days = days;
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
      .map(({ r, off }) => new RetentionCohort().fromJSON(r, days - off));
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
