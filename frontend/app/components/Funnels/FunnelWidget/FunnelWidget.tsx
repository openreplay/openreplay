import { useStore } from '@/mstore';
import { Button } from '@/ui/actions/button';
import { EmptyState } from '@/ui/feedback/EmptyState';
import { Tooltip } from '@/ui/overlays/tooltip';
import type { TFunction } from 'i18next';
import { ChevronRight } from 'lucide-react';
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

export function stageText(stage: FunnelStage, t: TFunction): string {
  const subs = Array.isArray(stage.subfilters) ? stage.subfilters : [];
  if (subs.length) {
    const parts = subs.map((sf) =>
      sf.value?.length && sf.value[0]
        ? `${sf.name} ${sf.operator} ${sf.value.join(` ${t('or')} `)}`
        : sf.name,
    );
    return `${stage.label} ${t('where')} ${parts.join(` ${stage.propertyOrder || 'and'} `)}`;
  }
  if (stage.value?.length && stage.value[0]) {
    return `${stage.label} ${stage.operator} ${stage.value
      .map((v) => `"${String(v)}"`)
      .join(` ${t('or')} `)}`;
  }
  return stage.label;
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
  // the drill-down filter outlives this component (a refetch remounts it):
  // start from the stage it still points at, so the next click clears it
  const [focusedFilter, setFocusedFilter] = React.useState<number | null>(
    () => {
      const n = stepCount(dashboardStore.drillDownFilter.filters);
      return n > 0 ? n - 1 : null;
    },
  );
  const funnel = data?.funnel || ({ stages: [] } as unknown as Funnel);
  const stages = funnel.stages;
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

  // fresh stage objects after a refetch: mark the one still in focus
  useEffect(() => {
    if (focusedFilter == null) return;
    stages.forEach((s, i) => s.updateKey('isActive', i === focusedFilter));
  }, [stages]);

  // a drill applied from outside (a dashboard's stage) marks its stage
  const drilledStages = stepCount(dashboardStore.drillDownFilter.filters);
  useEffect(() => {
    const want = drilledStages > 0 ? drilledStages - 1 : null;
    if (want === focusedFilter) return;
    setFocusedFilter(want);
    stages.forEach((s, i) =>
      s.updateKey('isActive', want == null ? true : i === want),
    );
  }, [drilledStages]);

  const applyDrillDown = (index: number) => {
    const ts = (drillPeriod ?? drillDownPeriod).toTimestamps();
    const next =
      index >= 0 && steps[index + 1] ? excludeStep(steps[index + 1]) : null;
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

  const focusStage = (index: number) => {
    const clearing = focusedFilter === index;
    stages.forEach((s, i) =>
      s.updateKey('isActive', clearing ? true : i === index),
    );
    setFocusedFilter(clearing ? null : index);
    applyDrillDown(clearing ? -1 : index);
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
  const compStages = compData?.funnel?.stages;
  const compConversion = compData?.funnel?.totalConversionsPercentage;
  const delta =
    compConversion != null
      ? funnel.totalConversionsPercentage - compConversion
      : null;

  return (
    <div
      className={`m-fn${horizontal ? ' m-fn--columns' : ''}${compact ? ' is-compact' : ''}${isWidget && !onDrill ? ' is-inert' : ''}`}
    >
      <ol className="m-fn__stages">
        {shown.map((index, i) => {
          const s = stages[index];
          const share = s.completedPercentageTotal;
          const inside = share >= INSIDE_MIN;
          const label = stageText(s, t);
          const c = compStages?.[index];
          const parts = partsAt(index);
          const scale = stages[0].count;
          const size = (pct: number) => ({
            [horizontal ? 'height' : 'width']: `${Math.max(2, pct)}%`,
          });
          const body = (
            <>
              <span className="m-fn__head">
                <span className="m-funnel__index">{index + 1}</span>
                <span className="m-fn__label m-truncate" title={label}>
                  {label}
                </span>
                <span className="m-fn__figs">
                  <span className="m-fn__count">{fmt(s.count)}</span>
                  {!inside && <span className="m-fn__pct">{share}%</span>}
                  {index > 0 && s.droppedCount > 0 && (
                    <span
                      className="m-fn__drop"
                      title={t(
                        '{{n}} {{unit}} did not reach this step · {{pct}}%',
                        {
                          n: fmt(s.droppedCount),
                          unit,
                          pct: s.droppedPercentage,
                        },
                      )}
                    >
                      −{fmt(s.droppedCount)}
                    </span>
                  )}
                </span>
              </span>
              <span className="m-fn__bars">
                <span className="m-fn__track" aria-hidden="true">
                  <span className="m-fn__fill" style={size(share)}>
                    {inside && <span className="m-fn__inside">{share}%</span>}
                  </span>
                  {index > 0 && (
                    <span
                      className="m-fn__skip"
                      title={t(
                        '{{n}} {{unit}} did not reach this step · {{pct}}%',
                        {
                          n: fmt(s.droppedCount),
                          unit,
                          pct: s.droppedPercentage,
                        },
                      )}
                    />
                  )}
                </span>
                {horizontal && parts.length ? (
                  <SubColumns parts={parts} scale={scale} topN={topN} />
                ) : null}
                {c ? (
                  <span
                    className="m-fn__ghost"
                    title={`${compLabel}: ${fmt(c.count)} ${unit} · ${c.completedPercentageTotal}%`}
                  >
                    <span
                      className="m-fn__ghost-fill"
                      style={size(c.completedPercentageTotal)}
                    />
                  </span>
                ) : null}
              </span>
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
                className={`m-fn__stage${focusedFilter === index ? ' is-focused' : ''}${s.isActive ? '' : ' is-muted'}`}
              >
                {isWidget && !onDrill ? (
                  <span
                    className="m-fn__stage-btn"
                    role="group"
                    aria-label={aria}
                  >
                    {body}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="m-fn__stage-btn"
                    aria-label={aria}
                    // a step's skipped part drills as its previous step does:
                    // reached that one, never did this one
                    onClick={(e) =>
                      focusStage(
                        (e.target as Element).closest('.m-fn__skip')
                          ? index - 1
                          : index,
                      )
                    }
                  >
                    {body}
                  </button>
                )}
                {parts.length ? (
                  <SubBars
                    parts={parts}
                    scale={scale}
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
            <dd>{funnel.totalConversionsPercentage}%</dd>
          </div>
          <div
            className="m-fn__stat"
            title={`${fmt(funnel.lostConversions)} ${unit}`}
          >
            <dt>{t('Lost conversion')}</dt>
            <dd>{funnel.lostConversionsPercentage}%</dd>
          </div>
          {compConversion != null && (
            <div className="m-fn__stat">
              <dt>{compLabel}</dt>
              <dd>
                {compConversion}%{delta ? <CompareTag delta={delta} /> : null}
              </dd>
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
