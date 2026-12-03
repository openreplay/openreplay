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
/** An API date ("2026-11-26") as the midnight starting it, in the app's timezone. */
export const dayOf = (date: string) =>
  DateTime.fromISO(date).startOf('day').toMillis();
/** "2026-11-26" */
export const dateOf = (ms: number) => DateTime.fromMillis(ms).toISODate()!;
/** A week ago: the latest start whose seven days are all known. */
export const defaultFirstSeen = () => addDays(startOfDay(Date.now()), -7);

/** "Nov 25" */
export const dayName = (ms: number) =>
  DateTime.fromMillis(ms).toFormat('LLL d');
/** "Tue, Nov 25" */
export const weekdayName = (ms: number) =>
  DateTime.fromMillis(ms).toFormat('ccc, LLL d');

/** The users first seen on one day, and how many came back on each later day. */
export class RetentionCohort {
  date = 0;
  users = 0;
  /** `back[d]` users back on day `d` itself, `back[0]` is everyone; `null` is
      a day that has not happened, a missing index is past the window */
  back: (number | null)[] = [];

  /** a `RetentionGroup` of the API, the card's and the audit report's alike */
  fromJSON(json: any, start: number, span: number) {
    const off = Number(json?.off) || 0;
    this.date = json?.date ? dayOf(json.date) : addDays(start, off);
    this.users = Number(json?.people) || 0;
    const cells = new Map<number, any>(
      (Array.isArray(json?.cells) ? json.cells : []).map((c: any) => [
        Number(c?.k),
        c,
      ]),
    );
    this.back = [this.users];
    for (let k = 1; k <= span - off; k++) {
      const c = cells.get(k);
      this.back.push(c ? Number(c.onDay ?? c.users) || 0 : null);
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
  /** the first-seen day the window starts on */
  start = 0;
  days: number = 7;
  /** one per first-seen day from the start up to today; the first is the line */
  cohorts: RetentionCohort[] = [];

  /** `RetentionCardData`; the report's adoption.retention `groups` read the same */
  fromJSON(json: any) {
    this.start = json?.start ? dayOf(json.start) : 0;
    this.days = Number(json?.days) || 7;
    this.cohorts = Array.isArray(json?.groups)
      ? json.groups.map((g: any) =>
          new RetentionCohort().fromJSON(g, this.start, this.days),
        )
      : [];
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
