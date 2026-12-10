import { filterStore, projectStore, useStore } from '@/mstore';
import { Button } from '@/ui/actions/button';
import { EmptyState } from '@/ui/feedback/EmptyState';
import { Tooltip } from '@/ui/overlays/tooltip';
import type { TFunction } from 'i18next';
import { ArrowDown, ChevronRight } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { CompareTag } from 'App/components/Charts/CompareTag';
import {
  type BreakdownPart,
  SubBars,
  SubColumns,
} from 'App/components/Charts/SubBars';
import 'App/components/Dashboard/charts.css';
import { useModal } from 'App/components/Modal';
import type { Filter } from 'App/mstore/types/filterConstants';
import FilterItem from 'App/mstore/types/filterItem';
import type Funnel from 'App/mstore/types/funnel';
import type FunnelStage from 'App/mstore/types/funnelStage';
import type Widget from 'App/mstore/types/widget';
import NoDataInWindow from 'Components/Dashboard/components/NoDataInWindow';

interface FunnelData {
  funnel: Funnel;
  funnelBreakdown?: Record<string, Funnel>;
  funnelBreakdownValues?: Record<string, string[]>;
}

interface Props {
  metric?: Widget;
  isWidget?: boolean;
  data: FunnelData;
  /** a stage was drilled into (a dashboard opens its card) */
  onDrill?: () => void;
  /** a dashboard tile's hidden steps open its card */
  onOpen?: () => void;
  /** the window the funnel is drawn over, when not the card's drill-down one */
  drillPeriod?: Record<string, any>;
  compData?: FunnelData;
}

const INSIDE_MIN = 12;
const fmt = (n: number) => (n ?? 0).toLocaleString();
/** where a stage was chosen: its bar, its next step's skipped part, or the compared period's */
type Door = 'bar' | 'skip' | 'prev';
// stage shares are rounded to whole percents; a change in points needs the counts
const shareOf = (count: number, first: number) =>
  first ? (count / first) * 100 : 0;
const pts = (now: number, before: number) =>
  Math.round((now - before) * 10) / 10;

/** the sessions a drill into step `index` lists, in words for its chip */
export function funnelDrillLabel(
  index: number,
  steps: number,
  excludesNext: boolean,
  t: TFunction,
): string {
  if (excludesNext) {
    return index === 0
      ? t('Did step 1, not step 2')
      : t('Did steps 1 to {{n}}, not step {{next}}', {
          n: index + 1,
          next: index + 2,
        });
  }
  if (index === 0) return t('Did step 1');
  return index === steps - 1
    ? t('Did all {{n}} steps', { n: steps })
    : t('Did steps 1 to {{n}}', { n: index + 1 });
}

// the backend reads an event whose properties are all negative as one the
// session must not have; operators without a negative twin can't be excluded
const NEGATED: Record<string, string> = {
  is: 'isNot',
  contains: 'notContains',
  on: 'notOn',
  '=': '!=',
};
const exclusions = new WeakSet<object>();

/** the step negated, so a drill stops at the step before it */
function excludeStep(step: FilterItem): FilterItem | null {
  // the properties toJson sends
  const props = (step.filters ?? []).filter(
    (p) =>
      p.operator === 'isAny' ||
      p.value?.some((v) => v !== '' && v !== null && v !== undefined),
  );
  if (!props.length || props.some((p) => !NEGATED[p.operator || 'is'])) {
    return null;
  }
  const copy = new FilterItem({
    ...JSON.parse(JSON.stringify(step)),
    filters: props.map((p) => ({
      ...JSON.parse(JSON.stringify(p)),
      operator: NEGATED[p.operator || 'is'],
    })),
  });
  exclusions.add(copy);
  return copy;
}

const stepCount = (filters: any[] = []) =>
  filters.filter((f) => f.isEvent && !exclusions.has(f)).length;

const TAG_EVENT = 'TAG_TRIGGER';
const projectFilters = (): Filter[] =>
  filterStore.filters[String(projectStore.activeSiteId)] ?? [];
const shownName = (f?: Filter) => f && (f.displayName || f.name);
// every tag is a TAG_TRIGGER event; which tag is in the step's value
const tagOf = (stage: FunnelStage) => {
  const id = String(stage.value?.[0] ?? '');
  return projectFilters().find(
    (f) => f.category === 'features' && String(f.id) === id,
  );
};
const eventOf = (name: string) =>
  projectFilters().find(
    (f) => f.isEvent && f.category !== 'features' && f.name === name,
  );

/** loads the steps' event properties for the names after "where"; changes once they're in */
export function useStepProperties(stages: FunnelStage[]): number {
  const [loaded, setLoaded] = React.useState(0);
  useEffect(() => {
    const ids = new Set<string>();
    stages.forEach((s) => {
      if (!s.subfilters?.length || s.type === TAG_EVENT) return;
      const event = eventOf(s.type);
      if (event && !event.filters?.length) ids.add(event.id);
    });
    if (!ids.size) return;
    let live = true;
    void Promise.all(
      [...ids].map((id) => filterStore.getEventFilters(id).catch(() => [])),
    ).then(() => {
      if (live) setLoaded((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [stages]);
  return loaded;
}

export function stageText(stage: FunnelStage, t: TFunction): string {
  const tag = stage.type === TAG_EVENT ? shownName(tagOf(stage)) : undefined;
  const event = tag ? undefined : eventOf(stage.type);
  const name = tag ?? shownName(event) ?? stage.label;
  const subs = (Array.isArray(stage.subfilters) ? stage.subfilters : []).filter(
    (sf) => !(tag && sf.name === 'tagId'),
  );
  if (subs.length) {
    const parts = subs.map((sf) => {
      const prop =
        shownName(event?.filters?.find((p) => p.name === sf.name)) ??
        shownName(
          projectFilters().find((f) => !f.isEvent && f.name === sf.name),
        ) ??
        sf.name;
      return sf.value?.length && sf.value[0]
        ? `${prop} ${sf.operator} ${sf.value.join(` ${t('or')} `)}`
        : prop;
    });
    return `${name} ${t('where')} ${parts.join(` ${stage.propertyOrder || 'and'} `)}`;
  }
  if (!tag && stage.value?.length && stage.value[0]) {
    return `${name} ${stage.operator} ${stage.value
      .map((v) => `"${String(v)}"`)
      .join(` ${t('or')} `)}`;
  }
  return name;
}

function FunnelWidget({
  metric,
  isWidget = false,
  data,
  compData,
  onDrill,
  onOpen,
  drillPeriod,
}: Props) {
  const { t } = useTranslation();
  const { dashboardStore, metricStore } = useStore();
  const { hideModal } = useModal();
  // the drill-down filter is the selection: it outlives a refetch's remount
  // and comes with a drill applied from outside (a dashboard's stage)
  const drilledStages = stepCount(dashboardStore.drillDownFilter.filters);
  const focusedFilter = drilledStages > 0 ? drilledStages - 1 : null;
  // kept in the drill's datum, so it comes along with a carried drill too
  const datumKey = dashboardStore.drillDatum?.key ?? '';
  const door: Door = datumKey.startsWith('funnel:')
    ? ((datumKey.split(':')[2] as Door) ?? 'bar')
    : 'bar';
  // a skipped figure and its part of the bar are lit as one
  const [hot, setHot] = React.useState<number | null>(null);
  const cool = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  const funnel = data?.funnel || ({ stages: [] } as unknown as Funnel);
  const stages = funnel.stages;
  useStepProperties(stages);
  const isUsers = metric?.metricFormat === 'userCount';
  const unit = isUsers ? t('users') : t('sessions');
  const horizontal = metric?.viewType === 'columnChart';
  const { drillDownFilter, drillDownPeriod } = dashboardStore;
  const comparisonPeriod = metric
    ? dashboardStore.comparisonPeriods[metric.metricId]
    : undefined;
  const metricFilters = metric?.series[0]?.filter.filters || [];
  // stages are the series' events only; its session filters hold for every stage
  const steps = metricFilters.filter((f) => f.isEvent);
  const noEvents = steps.length === 0;

  useEffect(
    () => () => {
      if (!isWidget) hideModal();
    },
    [],
  );

  const applyDrillDown = (index: number, via: Door = 'bar') => {
    const period =
      index >= 0 && via === 'prev' && comparisonPeriod
        ? comparisonPeriod
        : (drillPeriod ?? drillDownPeriod);
    const ts = period.toTimestamps?.() ?? period;
    const next =
      index >= 0 && steps[index + 1] ? excludeStep(steps[index + 1]) : null;
    dashboardStore.setDrillDatum(
      index < 0
        ? null
        : {
            key: `funnel:${index}:${via}`,
            label:
              funnelDrillLabel(index, steps.length, !!next, t) +
              (via === 'prev' ? ` · ${compLabel}` : ''),
          },
    );
    drillDownFilter.merge({
      filters:
        index < 0
          ? []
          : [
              ...steps.slice(0, index + 1),
              ...(next ? [next] : []),
              ...metricFilters.filter((f) => !f.isEvent),
            ],
      startTimestamp: ts.startTimestamp,
      endTimestamp: ts.endTimestamp,
    });
  };

  // a skipped part drills as its previous step's bar does; the same door again clears
  const focusStage = (index: number, via: Door = 'bar') => {
    const clearing = focusedFilter === index && door === via;
    applyDrillDown(clearing ? -1 : index, via);
    if (!clearing) onDrill?.();
  };

  const breakdown = data?.funnelBreakdown;
  const breakdownValues = data?.funnelBreakdownValues;
  const partsAt = (index: number): BreakdownPart[] =>
    breakdown
      ? Object.entries(breakdown)
          .map(([key, f]) => ({
            values: breakdownValues?.[key] ?? [key],
            count: f?.stages?.[index]?.count ?? 0,
          }))
          .filter((p) => p.count > 0)
          .sort((a, b) => b.count - a.count)
      : [];
  const topN = metricStore.breakdownTopN;

  const compLabel = React.useMemo(() => {
    if (!comparisonPeriod) return t('Previous period');
    const ts = comparisonPeriod.toTimestamps?.() ?? comparisonPeriod;
    if (!ts.startTimestamp || !ts.endTimestamp) return t('Previous period');
    return `${new Date(ts.startTimestamp).toLocaleDateString()} – ${new Date(ts.endTimestamp).toLocaleDateString()}`;
  }, [comparisonPeriod]);

  if (stages.length === 0) {
    return noEvents ? (
      <EmptyState
        mark="funnel"
        tight={isWidget}
        title={t('Select an event to start seeing the funnel')}
        hint={t('Add the first step in the definition.')}
      />
    ) : (
      <NoDataInWindow inGrid={isWidget} />
    );
  }

  const compact = isWidget && stages.length > 2;
  const shown = compact ? [0, stages.length - 1] : stages.map((_, i) => i);
  const hidden = compact ? stages.length - 2 : 0;
  const inert = isWidget && !onDrill;
  const compFunnel = compData?.funnel;
  const compStages = compFunnel?.stages;
  const compConversion = compFunnel?.totalConversionsPercentage;
  const compared = compConversion != null;
  const first = stages[0].count;
  const compFirst = compStages?.[0]?.count ?? 0;
  const totalPts = compFunnel
    ? pts(
        shareOf(funnel.totalConversions, first),
        shareOf(compFunnel.totalConversions, compFirst),
      )
    : 0;
  const ptsUnit = ` ${t('pts')}`;
  const skipChosen = focusedFilter != null && door !== 'bar';
  // two boxes with the row between them: the hover outlasts the pointer a moment
  const skipHover = (index: number) =>
    inert
      ? {}
      : {
          onPointerEnter: () => {
            clearTimeout(cool.current);
            setHot(index);
          },
          onPointerLeave: () => {
            cool.current = setTimeout(() => setHot(null), 160);
          },
        };

  return (
    <div
      className={`m-fn${horizontal ? ' m-fn--columns' : ''}${compact ? ' is-compact' : ''}${inert ? ' is-inert' : ''}${focusedFilter != null ? ' has-focus' : ''}${skipChosen ? ' has-skip' : ''}${compared ? ' has-compare' : ''}`}
    >
      <ol className="m-fn__stages">
        {shown.map((index, i) => {
          const s = stages[index];
          const share = s.completedPercentageTotal;
          const inside = share >= INSIDE_MIN;
          const label = stageText(s, t);
          const c = compStages?.[index];
          const parts = partsAt(index);
          const size = (pct: number) => ({
            [horizontal ? 'height' : 'width']: `${Math.max(2, pct)}%`,
          });
          // a skipped part spans from the bar's start to the previous step's share, under the fill
          const reach = (pct: number) => ({
            [horizontal ? 'height' : 'width']: `${pct}%`,
          });
          const skips = index > 0 && s.droppedCount > 0;
          const reached = focusedFilter != null && index <= focusedFilter;
          const skippedHere = skipChosen && index === focusedFilter + 1;
          const stepPts =
            c && index > 0
              ? pts(shareOf(s.count, first), shareOf(c.count, compFirst))
              : 0;
          const chooseSkip = (via: Door) =>
            inert ? undefined : () => focusStage(index - 1, via);
          const skipTitle = t(
            '{{n}} {{unit}} did not reach this step · {{pct}}%',
            {
              n: fmt(s.droppedCount),
              unit,
              pct: s.droppedPercentage,
            },
          );
          const skipped = (
            <>
              <ArrowDown size={11} aria-hidden="true" />
              {t('{{n}} skipped', { n: fmt(s.droppedCount) })}
            </>
          );
          const aria = t(
            'Step {{n}}, {{label}}: {{value}} {{unit}}, {{pct}}%',
            {
              n: index + 1,
              label,
              value: fmt(s.count),
              unit,
              pct: share,
            },
          );
          return (
            <React.Fragment key={index}>
              {i === 1 && hidden > 0 && (
                <li className="m-fn__gap">
                  <Button variant="subtle" onClick={onOpen}>
                    {t('{{n}} more steps', { n: hidden, count: hidden })}
                    <ChevronRight size={13} />
                  </Button>
                </li>
              )}
              <li
                className={`m-fn__stage${reached ? ' is-focused' : ''}${skippedHere ? ' is-skipped' : ''}${hot === index ? ' is-hot' : ''}`}
              >
                {/* the row is the step's click; the skipped figure and parts have their own */}
                <div
                  className="m-fn__stage-btn"
                  role={inert ? 'group' : undefined}
                  aria-label={inert ? aria : undefined}
                  onClick={
                    inert
                      ? undefined
                      : (e) => {
                          if (
                            !(e.target as Element).closest(
                              '.m-fn__drop, .m-fn__skip, .m-fn__ghost-skip',
                            )
                          )
                            focusStage(index);
                        }
                  }
                >
                  <span className="m-fn__head">
                    <span className="m-funnel__index">{index + 1}</span>
                    {inert ? (
                      <span className="m-fn__label m-truncate" title={label}>
                        {label}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="m-fn__label m-fn__hit m-truncate"
                        title={label}
                        aria-label={aria}
                        aria-pressed={focusedFilter === index}
                      >
                        {label}
                      </button>
                    )}
                    <span className="m-fn__figs">
                      <span className="m-fn__count">{fmt(s.count)}</span>
                      {!inside && <span className="m-fn__pct">{share}%</span>}
                      {stepPts ? (
                        <CompareTag delta={stepPts} unit={ptsUnit} />
                      ) : null}
                      {!skips ? null : inert ? (
                        <span className="m-fn__drop" title={skipTitle}>
                          {skipped}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="m-fn__drop"
                          title={skipTitle}
                          aria-pressed={skippedHere}
                          onClick={chooseSkip('skip')}
                          {...skipHover(index)}
                        >
                          {skipped}
                        </button>
                      )}
                    </span>
                  </span>
                  <span className="m-fn__bars">
                    <span className="m-fn__track" aria-hidden="true">
                      <span className="m-fn__fill" style={size(share)}>
                        {inside && (
                          <span className="m-fn__inside">{share}%</span>
                        )}
                      </span>
                      {skips ? (
                        <span
                          className="m-fn__skip"
                          title={skipTitle}
                          style={reach(
                            stages[index - 1].completedPercentageTotal,
                          )}
                          onClick={chooseSkip('skip')}
                          {...skipHover(index)}
                        >
                          {compared ? <span>{fmt(s.droppedCount)}</span> : null}
                        </span>
                      ) : null}
                    </span>
                    {horizontal && parts.length ? (
                      <SubColumns parts={parts} scale={first} topN={topN} />
                    ) : null}
                    {c ? (
                      <span
                        className="m-fn__ghost"
                        title={`${compLabel}: ${fmt(c.count)} ${unit} · ${c.completedPercentageTotal}%${
                          index > 0 && c.droppedCount > 0
                            ? ` · ${t('{{n}} skipped', { n: fmt(c.droppedCount) })}`
                            : ''
                        }`}
                      >
                        <span
                          className="m-fn__ghost-fill"
                          style={size(c.completedPercentageTotal)}
                        >
                          {c.completedPercentageTotal >= INSIDE_MIN && (
                            <span className="m-fn__inside m-fn__inside--prev">
                              {c.completedPercentageTotal}%
                            </span>
                          )}
                        </span>
                        {index > 0 && c.droppedCount > 0 ? (
                          <span
                            className="m-fn__ghost-skip"
                            style={reach(
                              compStages![index - 1].completedPercentageTotal,
                            )}
                            onClick={chooseSkip('prev')}
                            {...skipHover(index)}
                          >
                            <span>{fmt(c.droppedCount)}</span>
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </span>
                </div>
                {parts.length ? (
                  <SubBars
                    parts={parts}
                    scale={first}
                    parent={s.count}
                    topN={topN}
                    unit={unit}
                    bars={!horizontal}
                    inert={isWidget}
                  />
                ) : null}
              </li>
            </React.Fragment>
          );
        })}
      </ol>
      <footer className="m-fn__foot">
        <dl className="m-fn__stats">
          <div
            className="m-fn__stat"
            title={t('{{n}} {{unit}} reached the last step', {
              n: fmt(funnel.totalConversions),
              unit,
            })}
          >
            <dt>{t('Total conversion')}</dt>
            <dd>
              {funnel.totalConversionsPercentage}%
              {totalPts ? <CompareTag delta={totalPts} unit={ptsUnit} /> : null}
            </dd>
          </div>
          <div
            className="m-fn__stat"
            title={`${fmt(funnel.lostConversions)} ${unit}`}
          >
            <dt>{t('Lost conversion')}</dt>
            <dd>{funnel.lostConversionsPercentage}%</dd>
          </div>
          {compared && (
            <div className="m-fn__stat">
              <dt>{compLabel}</dt>
              <dd>{compConversion}%</dd>
            </div>
          )}
          {funnel.totalDropDueToIssues > 0 && (
            <div className="m-fn__stat">
              <dt>{t('Dropped due to issues')}</dt>
              <dd>
                <Tooltip title={unit}>
                  <span>{fmt(funnel.totalDropDueToIssues)}</span>
                </Tooltip>
              </dd>
            </div>
          )}
        </dl>
      </footer>
    </div>
  );
}

export default observer(FunnelWidget);
