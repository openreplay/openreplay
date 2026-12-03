import {
  type FeatureKind,
  TOP_FEATURES,
  featureKindsOf,
} from 'App/mstore/types/featureUsage';
import {
  addDays,
  dateOf,
  defaultFirstSeen,
  isWeekend,
  startOfDay,
} from 'App/mstore/types/retention';

import BaseService from './BaseService';

/**
 * Chart data of the User retention and Feature usage cards. The API does not
 * serve either type yet: both answer from fixtures, in the shape the card
 * parsers (`Retention`, `FeatureUsage`) read, seeded by the definition so the
 * same card draws the same thing twice and a filter visibly moves it.
 */
export default class ProductCardsService extends BaseService {
  async getRetention(params: any, signal?: AbortSignal): Promise<any> {
    await latency(signal);
    const start = startOfDay(
      Number(params.startTimestamp) || defaultFirstSeen(),
    );
    const days = Number(params.retentionDays) === 14 ? 14 : 7;
    return retentionFixture(seedOf(params), start, days);
  }

  async getFeatureUsage(params: any, signal?: AbortSignal): Promise<any> {
    await latency(signal);
    const seed = `${seedOf(params)}|${params.startTimestamp}|${params.endTimestamp}`;
    return featureUsageFixture(seed, featureKindsOf(params.metricValue));
  }
}

const latency = (signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const tm = setTimeout(resolve, 350);
    signal?.addEventListener('abort', () => {
      clearTimeout(tm);
      reject(new DOMException('Aborted', 'AbortError'));
    });
  });

const hashOf = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};
const unit = (seed: string) => (hashOf(seed) % 10_000) / 10_000;

const seedOf = (params: any) =>
  JSON.stringify(
    (params.series ?? []).flatMap((s: any) =>
      (s.filter?.filters ?? []).map((f: any) => [f.name, f.operator, f.value]),
    ),
  );

const pct1 = (n: number, of: number) =>
  of ? Math.round((n / of) * 1000) / 10 : 0;

/** `RetentionCardData`. Falls off quickly, then holds; fewer people come back
    on a weekend, and people first seen on a weekend come back less. */
function retentionFixture(seed: string, start: number, days: number) {
  const today = startOfDay(Date.now());
  const scale = 0.82 + unit(`ret:scale:${seed}`) * 0.3;
  const groups: {
    off: number;
    date: string;
    people: number;
    cells: {
      k: number;
      date: string;
      users: number;
      pct: number;
      onDay: number;
      onDayPct: number;
    }[];
  }[] = [];
  for (let off = 0; off < days; off++) {
    const date = addDays(start, off);
    if (date > today) break;
    const weekendGroup = isWeekend(date);
    const u = unit(`ret:u:${seed}:${date}`);
    const people = Math.round(
      (weekendGroup ? 34 + u * 30 : 104 + u * 92) * scale,
    );
    const onDay: number[] = [];
    for (let k = 1; k <= days - off; k++) {
      const at = addDays(date, k);
      if (at > today) break;
      const base = 19 + 21 * Math.exp(-(k - 1) / 4.5);
      const jitter = 0.84 + unit(`ret:j:${seed}:${date}:${k}`) * 0.32;
      const pct =
        base *
        jitter *
        scale *
        (isWeekend(at) ? 0.46 : 1) *
        (weekendGroup ? 0.42 : 1);
      onDay.push(Math.round((people * Math.min(96, Math.max(1, pct))) / 100));
    }
    // back on day k or a later one: never below the day itself, never rising
    const later: number[] = [];
    for (let i = onDay.length - 1; i >= 0; i--) {
      const next = later[i + 1] ?? 0;
      later[i] = Math.min(
        people,
        Math.max(next, onDay[i] + Math.round(next * 0.4)),
      );
    }
    groups.push({
      off,
      date: dateOf(date),
      people,
      cells: onDay.map((n, i) => ({
        k: i + 1,
        date: dateOf(addDays(date, i + 1)),
        users: later[i],
        pct: pct1(later[i], people),
        onDay: n,
        onDayPct: pct1(n, people),
      })),
    });
  }
  const first = groups[0];
  return {
    unit: 'day',
    start: dateOf(start),
    days,
    users: first?.people ?? 0,
    points: first
      ? [
          { k: 0, users: first.people, of: first.people, pct: 100 },
          ...first.cells.map((c) => ({
            k: c.k,
            users: c.onDay,
            of: first.people,
            pct: c.onDayPct,
          })),
        ]
      : [],
    groups,
  };
}

type Fixture = {
  label: string;
  kind: FeatureKind;
  popularity: number;
  frequency: number;
  perUser: number;
};

const FEATURES: Fixture[] = [
  {
    label: '/:id/sessions',
    kind: 'page',
    popularity: 92.2,
    frequency: 9.6,
    perUser: 14.2,
  },
  {
    label: 'session_list_viewed',
    kind: 'event',
    popularity: 84.5,
    frequency: 5.8,
    perUser: 9.3,
  },
  {
    label: 'Session Player',
    kind: 'page',
    popularity: 61.4,
    frequency: 6.5,
    perUser: 14.4,
  },
  {
    label: 'session_opened',
    kind: 'event',
    popularity: 55.8,
    frequency: 4.8,
    perUser: 11.8,
  },
  {
    label: 'Sessions',
    kind: 'click',
    popularity: 53.2,
    frequency: 4.1,
    perUser: 10.6,
  },
  {
    label: 'Main',
    kind: 'click',
    popularity: 41.5,
    frequency: 4.2,
    perUser: 13.9,
  },
  {
    label: 'Past 24 Hours',
    kind: 'click',
    popularity: 35.4,
    frequency: 0.7,
    perUser: 2.6,
  },
  {
    label: 'Playhead',
    kind: 'click',
    popularity: 34.0,
    frequency: 4.4,
    perUser: 17.6,
  },
  {
    label: 'Finish setting up',
    kind: 'click',
    popularity: 33.3,
    frequency: 2.6,
    perUser: 10.7,
  },
  {
    label: '/:id/onboarding/installing',
    kind: 'page',
    popularity: 26.5,
    frequency: 0.4,
    perUser: 1.9,
  },
  {
    label: 'Filters',
    kind: 'click',
    popularity: 25.2,
    frequency: 1.8,
    perUser: 7.1,
  },
  {
    label: 'filter_applied',
    kind: 'event',
    popularity: 24.5,
    frequency: 2.2,
    perUser: 8.9,
  },
  {
    label: '/:id/dashboard',
    kind: 'page',
    popularity: 23.8,
    frequency: 1.9,
    perUser: 7.9,
  },
  {
    label: 'Play',
    kind: 'click',
    popularity: 23.5,
    frequency: 3.1,
    perUser: 13.1,
  },
  {
    label: 'dashboard_viewed',
    kind: 'event',
    popularity: 22.3,
    frequency: 1.4,
    perUser: 6.2,
  },
  {
    label: 'search_performed',
    kind: 'event',
    popularity: 21.4,
    frequency: 1.7,
    perUser: 7.9,
  },
  {
    label: '/:id/metrics',
    kind: 'page',
    popularity: 20.9,
    frequency: 1.2,
    perUser: 5.7,
  },
  {
    label: 'Preferences',
    kind: 'page',
    popularity: 18.0,
    frequency: 0.6,
    perUser: 3.3,
  },
  {
    label: 'Add to dashboard',
    kind: 'click',
    popularity: 17.2,
    frequency: 0.5,
    perUser: 2.9,
  },
  {
    label: 'Skip inactivity',
    kind: 'click',
    popularity: 16.0,
    frequency: 0.9,
    perUser: 5.6,
  },
  {
    label: '/:id/live',
    kind: 'page',
    popularity: 15.3,
    frequency: 0.9,
    perUser: 5.9,
  },
  {
    label: 'note_created',
    kind: 'event',
    popularity: 14.1,
    frequency: 0.4,
    perUser: 2.8,
  },
  {
    label: '/:id/bookmarks',
    kind: 'page',
    popularity: 12.4,
    frequency: 0.3,
    perUser: 2.4,
  },
  {
    label: '/login',
    kind: 'page',
    popularity: 11.9,
    frequency: 0.2,
    perUser: 1.7,
  },
  {
    label: 'card_created',
    kind: 'event',
    popularity: 10.7,
    frequency: 0.3,
    perUser: 2.8,
  },
  {
    label: 'Share',
    kind: 'click',
    popularity: 10.2,
    frequency: 0.2,
    perUser: 1.9,
  },
  {
    label: 'session_shared',
    kind: 'event',
    popularity: 9.5,
    frequency: 0.2,
    perUser: 2.1,
  },
  {
    label: '/:id/spots',
    kind: 'page',
    popularity: 9.0,
    frequency: 0.3,
    perUser: 3.3,
  },
  {
    label: 'assist_started',
    kind: 'event',
    popularity: 7.5,
    frequency: 0.2,
    perUser: 2.6,
  },
  {
    label: 'export_clicked',
    kind: 'event',
    popularity: 6.6,
    frequency: 0.1,
    perUser: 1.5,
  },
];

/** `FeatureAuditData`: the top 10 of the kinds asked for, most popular first. */
function featureUsageFixture(seed: string, kinds: readonly FeatureKind[]) {
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const total = Math.round(380 + unit(`fu:users:${seed}`) * 160);
  const items = FEATURES.filter((f) => kinds.includes(f.kind))
    .map((f) => {
      const k = 0.86 + unit(`fu:${seed}:${f.label}`) * 0.24;
      const popularity = r1(Math.min(100, f.popularity * k));
      const users = Math.max(1, Math.round((total * popularity) / 100));
      const perUser = r1(f.perUser * (2 - k));
      return {
        ...f,
        popularity,
        frequency: r1(f.frequency * k),
        perUser,
        users,
        uses: Math.round(users * perUser),
      };
    })
    .sort((a, b) => b.popularity - a.popularity)
    .slice(0, TOP_FEATURES)
    .map((f, i) => ({ n: i + 1, ...f }));
  return {
    users: total,
    uses: items.reduce((sum, f) => sum + f.uses, 0),
    items,
  };
}
