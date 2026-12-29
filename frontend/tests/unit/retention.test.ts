import Retention, {
  RetentionCohort,
  addDays,
  startOfDay,
} from 'App/mstore/types/retention';

const line = (
  api: any,
  days = api.days.length,
  start = addDays(startOfDay(Date.now()), -days),
) =>
  new Retention().fromJSON({ series: { s: api } }, { series: 's', start, days })
    .first!;
const shares = (c: RetentionCohort) =>
  c.back.map((_, d) => {
    const v = c.share(d);
    return v == null ? v : Math.round(v * 10) / 10;
  });

describe('retention line', () => {
  it('is 100% when a new user a day comes back every day', () => {
    const c = line({
      usersCount: 7,
      uuidUsersCount: 0,
      days: [7, 6, 5, 4, 3, 2, 1],
      uuidDays: Array(7).fill(null),
      eligible: [7, 6, 5, 4, 3, 2, 1],
      uuidEligible: Array(7).fill(0),
    });
    expect(c.users).toBe(7);
    expect(shares(c)).toEqual(Array(8).fill(100));
  });

  it('is a share of the identified and anonymous users who had that day', () => {
    // day 1: (14 + 3) of (30 + 4), day 2: (2 + 1) of (10 + 2)
    const c = line({
      usersCount: 30,
      uuidUsersCount: 4,
      days: [14, 2],
      uuidDays: [3, 1],
      eligible: [30, 10],
      uuidEligible: [4, 2],
    });
    expect(shares(c)).toEqual([100, 50, 25]);
  });

  it('has no value for a day nobody had, and 0 when nobody came back', () => {
    const c = line({
      usersCount: 3,
      uuidUsersCount: 0,
      days: [0, null],
      uuidDays: [null, null],
      eligible: [3, 0],
      uuidEligible: [0, 0],
    });
    expect(shares(c)).toEqual([100, 0, null]);
  });
});

describe('retention cohorts', () => {
  it('keeps a row a share of all its users', () => {
    const start = addDays(startOfDay(Date.now()), -2);
    const iso = (ms: number) => {
      const d = new Date(ms);
      const two = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
    };
    const r = new Retention().fromJSON(
      {
        series: {
          s: [
            {
              date: iso(start),
              usersCount: 8,
              uuidUsersCount: 2,
              days: [4, 1],
              uuidDays: [1, 0],
            },
            {
              date: iso(addDays(start, 1)),
              usersCount: 0,
              uuidUsersCount: 0,
              days: [0],
              uuidDays: [0],
            },
          ],
        },
      },
      { series: 's', start, days: 2 },
    );
    expect(r.cohorts.map(shares)).toEqual([
      [100, 50, 10],
      [0, 0],
    ]);
  });

  // the audit report fills a row without fromJSON
  it('divides by the users of a row built by hand', () => {
    const c = new RetentionCohort();
    c.users = 4;
    c.back = [4, 2, 1];
    expect(shares(c)).toEqual([100, 50, 25]);
  });
});
