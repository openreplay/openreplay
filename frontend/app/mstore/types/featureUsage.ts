export const TOP_FEATURES = 10;

const pct = (n: number, of: number) => (of > 0 ? (n / of) * 100 : 0);

/** A saved tag, and how much the users used it. */
export class FeatureUsageItem {
  tagId = 0;
  name = '';
  /** unique users who used it */
  users = 0;
  /** times it was used */
  uses = 0;
  /** share of the window's users who used it, 0..100 */
  popularity = 0;
  /** its share of the uses of every feature, 0..100 */
  frequency = 0;
  /** average uses per person, among the people who used it */
  perUser = 0;

  fromJSON(json: any, totalUsers: number, totalUsage: number) {
    this.tagId = Number(json?.tagId) || 0;
    this.name = String(json?.tagName ?? '');
    this.users = Number(json?.usersCount) || 0;
    this.uses = Number(json?.usageCount) || 0;
    this.popularity = pct(this.users, totalUsers);
    this.frequency = pct(this.uses, totalUsage);
    this.perUser = this.users ? this.uses / this.users : 0;
    return this;
  }
}

export default class FeatureUsage {
  /** users in the window */
  users = 0;
  /** uses of every feature in the window */
  uses = 0;
  /** the top features, most popular first */
  features: FeatureUsageItem[] = [];

  /** `{ series: { [name]: { tags, totalUsers, totalUsage } } }`: the card's one series */
  fromJSON(json: any, series?: string) {
    const bySeries = json?.series ?? {};
    const found =
      (series ? bySeries[series] : undefined) ?? Object.values(bySeries)[0];
    this.users = Number(found?.totalUsers) || 0;
    this.uses = Number(found?.totalUsage) || 0;
    this.features = Array.isArray(found?.tags)
      ? found.tags
          .map((f: any) =>
            new FeatureUsageItem().fromJSON(f, this.users, this.uses),
          )
          .sort(
            (a: FeatureUsageItem, b: FeatureUsageItem) =>
              b.users - a.users || b.uses - a.uses,
          )
          .slice(0, TOP_FEATURES)
      : [];
    return this;
  }
}
