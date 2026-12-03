export type FeatureKind = 'page' | 'click' | 'event';
/** in the legend's order */
export const FEATURE_KINDS: readonly FeatureKind[] = ['page', 'click', 'event'];
export const TOP_FEATURES = 10;

export const featureKindsOf = (value: unknown): FeatureKind[] => {
  const picked = Array.isArray(value)
    ? FEATURE_KINDS.filter((k) => value.includes(k))
    : [];
  return picked.length ? picked : [...FEATURE_KINDS];
};

/** A page, a click or a custom event, and how much the users used it. */
export class FeatureUsageItem {
  name = '';
  kind: FeatureKind = 'page';
  /** unique users who used it */
  users = 0;
  /** times it was used */
  uses = 0;
  /** share of the window's unique users who used it, 0..100 */
  popularity = 0;
  /** its share of all page views, clicks and custom events, 0..100 */
  frequency = 0;
  /** average uses per person, among the people who used it */
  perUser = 0;

  fromJSON(json: any) {
    this.name = String(json?.label ?? '');
    this.kind = FEATURE_KINDS.includes(json?.kind) ? json.kind : 'page';
    this.users = Number(json?.users) || 0;
    this.uses = Number(json?.uses) || 0;
    this.popularity = Number(json?.popularity) || 0;
    this.frequency = Number(json?.frequency) || 0;
    this.perUser = Number(json?.perUser) || 0;
    return this;
  }
}

export default class FeatureUsage {
  /** unique users in the window */
  users = 0;
  /** the top features of the kinds asked for, most popular first */
  features: FeatureUsageItem[] = [];

  /** `FeatureAuditData`: the card's chart and the report's adoption.features */
  fromJSON(json: any) {
    this.users = Number(json?.users) || 0;
    this.features = Array.isArray(json?.items)
      ? json.items
          .map((f: any) => new FeatureUsageItem().fromJSON(f))
          .sort(
            (a: FeatureUsageItem, b: FeatureUsageItem) =>
              b.popularity - a.popularity,
          )
          .slice(0, TOP_FEATURES)
      : [];
    return this;
  }
}
