/* The facet rail's three verbs over a page's rules: every box starts ticked,
   unticking leaves a value out (`isNot`), Only keeps one (`is`), Select all
   drops the facet's rules. */

export interface FacetRule {
  name: string;
  operator: string;
  value: string[];
}

export type SameValue = (a: string, b: string) => boolean;
const caseless: SameValue = (a, b) => a.toLowerCase() === b.toLowerCase();

const facetRule = (rules: readonly FacetRule[], key: string, o: string) =>
  rules.find((r) => r.name === key && r.operator === o);

/** a box is ticked unless the facet's rules leave its value out */
export function facetOn(
  rules: readonly FacetRule[],
  key: string,
  value: string,
  same: SameValue = caseless,
): boolean {
  const is = facetRule(rules, key, 'is');
  const not = facetRule(rules, key, 'isNot');
  if (not?.value.some((v) => same(v, value))) return false;
  return is ? is.value.some((v) => same(v, value)) : true;
}

/** the values a facet's rules name, so a box can always be put back */
export const facetNamed = (rules: readonly FacetRule[], key: string) => [
  ...(facetRule(rules, key, 'is')?.value ?? []),
  ...(facetRule(rules, key, 'isNot')?.value ?? []),
];

/** the facet's one rule after a box is ticked or unticked; null when every
    box (or none) is left: no filter. `includeOnly` keeps the `is` form for a
    key the API cannot exclude by. */
export function facetToggleValues(
  rules: readonly FacetRule[],
  key: string,
  value: string,
  listed: readonly string[],
  {
    same = caseless,
    includeOnly = false,
  }: { same?: SameValue; includeOnly?: boolean } = {},
): { operator: 'is' | 'isNot'; values: string[] } | null {
  const all = [...listed];
  for (const v of [...facetNamed(rules, key), value])
    if (!all.some((x) => same(x, v))) all.push(v);
  const narrowed = facetRule(rules, key, 'is') != null;
  const next = all.filter((v) =>
    same(v, value)
      ? !facetOn(rules, key, v, same)
      : facetOn(rules, key, v, same),
  );
  if (next.length === 0 || next.length === all.length) return null;
  return narrowed || includeOnly
    ? { operator: 'is', values: next }
    : {
        operator: 'isNot',
        values: all.filter((v) => !next.some((x) => same(x, v))),
      };
}

/** a facet's rules replaced by one, in its first rule's place, so a chip
    does not jump to the end of the bar each time a box is ticked */
export function replaceFacet<R extends { name: string; operator?: string }>(
  rules: readonly R[],
  key: string,
  next: R | null,
): R[] {
  const mine = (r: R) =>
    r.name === key && (r.operator === 'is' || r.operator === 'isNot');
  const at = rules.findIndex(mine);
  const rest = rules.filter((r) => !mine(r));
  if (!next) return rest;
  const before =
    at < 0 ? rest.length : rules.slice(0, at).filter((r) => !mine(r)).length;
  return [...rest.slice(0, before), next, ...rest.slice(before)];
}
