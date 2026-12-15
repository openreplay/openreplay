export const TOP_FEATURES = 10;

/** The kinds ranked, as the API names them, in the legend's order. */
export const FEATURE_KINDS = ['location', 'click', 'custom'] as const;
export type FeatureKind = (typeof FEATURE_KINDS)[number];

const pct = (n: number, of: number) => (of > 0 ? (n / of) * 100 : 0);

const kindOf = (json: any): FeatureKind => {
  if (json?.autoCaptured === false) return 'custom';
  const name = String(json?.eventName ?? '').toUpperCase();
  return name === 'LOCATION'
    ? 'location'
    : name === 'CLICK'
      ? 'click'
      : 'custom';
};

/** A page, a click or a custom event, and how much the users used it. */
export class FeatureUsageItem {
  kind: FeatureKind = 'custom';
  /** the event: LOCATION, CLICK or the custom event's name */
  event = '';
  /** the page's path, the click's label or the custom event's name */
  name = '';
  /** unique users who used it */
  users = 0;
  /** times it was used */
  uses = 0;
  /** share of the window's users who used it, 0..100 */
  popularity = 0;
  /** its share of the page views, clicks and custom events of the kinds asked for, 0..100 */
  frequency = 0;
  /** average uses per person, among the people who used it */
  perUser = 0;

  get key() {
    return `${this.kind}:${this.name}`;
  }

  fromJSON(json: any, totalUsers: number, totalEvents: number) {
    this.kind = kindOf(json);
    this.event = String(json?.eventName ?? '');
    this.name =
      this.kind === 'custom' ? this.event : String(json?.value ?? this.event);
    this.users = Number(json?.usersCount) || 0;
    this.uses = Number(json?.eventsCount) || 0;
    this.popularity = pct(this.users, totalUsers);
    this.frequency = pct(this.uses, totalEvents);
    this.perUser = this.users ? this.uses / this.users : 0;
    return this;
  }
}

/** Popular and frequent at once: each figure against the set's highest, multiplied; ties keep popularity. */
export function rankByImportance(
  features: FeatureUsageItem[],
): FeatureUsageItem[] {
  const maxP = Math.max(...features.map((f) => f.popularity), 0.001);
  const maxF = Math.max(...features.map((f) => f.frequency), 0.001);
  const score = (f: FeatureUsageItem) =>
    Math.sqrt((f.popularity / maxP) * (f.frequency / maxF));
  return [...features].sort(
    (a, b) => score(b) - score(a) || b.popularity - a.popularity,
  );
}

export default class FeatureUsage {
  /** users in the window, whatever they used */
  users = 0;
  /** page views, clicks and custom events of the kinds asked for */
  uses = 0;
  /** the top features, most important first */
  features: FeatureUsageItem[] = [];

  /** `{ series: { [name]: { events, totalUsers, totalEvents } } }`: the card's one series */
  fromJSON(json: any, series?: string) {
    const bySeries = json?.series ?? {};
    const found =
      (series ? bySeries[series] : undefined) ?? Object.values(bySeries)[0];
    this.users = Number(found?.totalUsers) || 0;
    this.uses = Number(found?.totalEvents) || 0;
    this.features = Array.isArray(found?.events)
      ? rankByImportance(
          found.events.map((f: any) =>
            new FeatureUsageItem().fromJSON(f, this.users, this.uses),
          ),
        ).slice(0, TOP_FEATURES)
      : [];
    return this;
  }
}
