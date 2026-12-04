import { useChartTheme } from '@/ui/data/chart';
import { Loader } from '@/ui/feedback/Loader';
import { LargerScreenOnly } from '@/ui/layout/LargerScreenOnly';
import { getStartAndEndTimestampsByDensity } from 'Types/dashboard/helper';
import { FilterKey } from 'Types/filter/filterType';
import { observer } from 'mobx-react-lite';
import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useInView } from 'react-intersection-observer';

import CustomMetricPercentage from 'App/components/Dashboard/Widgets/CustomMetricsWidgets/CustomMetricPercentage';
import CustomMetricTableErrors from 'App/components/Dashboard/Widgets/CustomMetricsWidgets/CustomMetricTableErrors';
import CustomMetricTableSessions from 'App/components/Dashboard/Widgets/CustomMetricsWidgets/CustomMetricTableSessions';
import {
  ERRORS,
  FEATURE_USAGE,
  FUNNEL,
  HEATMAP,
  INSIGHTS,
  RETENTION,
  TABLE,
  TIMESERIES,
  USER_PATH,
  WEBVITALS,
} from 'App/constants/card';
import { useStore } from 'App/mstore';
import FilterItem from 'App/mstore/types/filterItem';
import type {
  FeatureKind,
  FeatureUsageItem,
} from 'App/mstore/types/featureUsage';
import { addDays } from 'App/mstore/types/retention';
import { debounce } from 'App/utils';
import {
  type NestedData,
  buildLevelTree,
  collectTimestamps,
  getDepth,
  remapTimestamps,
  selectTopLeaves,
} from 'App/utils/breakdownTree';
import { hasRuleValue } from 'App/utils/hasRuleValue';
import { hasSampling } from 'App/utils/split-utils';
import type { RetentionDatum } from 'Components/Charts/RetentionChart';
import TrendChart from 'Components/Charts/TrendChart';
import SessionsBy from 'Components/Dashboard/Widgets/CustomMetricsWidgets/SessionsBy';
import NoDataInWindow from 'Components/Dashboard/components/NoDataInWindow';

import BugNumChart from '../../Widgets/CustomMetricsWidgets/BigNumChart';
import { breakdownName } from '../BreakdownFilter/breakdownDimensions';
import ChartLoading from './ChartLoading';

// Only one of these renders per card, so each one is its own chunk; the
// <Suspense> at the render site below covers them all.
const ClickMapCard = lazy(
  () =>
    import('App/components/Dashboard/Widgets/CustomMetricsWidgets/ClickMapCard'),
);
const PageThumbnail = lazy(
  () =>
    import('App/components/Dashboard/Widgets/CustomMetricsWidgets/ClickMapCard/PageThumbnail'),
);
const InsightsCard = lazy(
  () =>
    import('App/components/Dashboard/Widgets/CustomMetricsWidgets/InsightsCard'),
);
const FunnelWidget = lazy(() => import('App/components/Funnels/FunnelWidget'));
const FunnelTable = lazy(
  () => import('../../../Funnels/FunnelWidget/FunnelTable'),
);
const SankeyChart = lazy(() => import('Components/Charts/SankeyChart'));
const SunBurstChart = lazy(
  () => import('Components/Charts/SunburstChart/Sunburst'),
);
const WebVitalsChart = lazy(() => import('Components/Charts/WebVitals'));
const RetentionChart = lazy(() => import('Components/Charts/RetentionChart'));
const FeatureUsageChart = lazy(
  () => import('Components/Charts/FeatureUsageChart'),
);
const WidgetPredefinedChart = lazy(() => import('../WidgetPredefinedChart'));
const BreakdownDatatable = lazy(
  () => import('../WidgetDatatable/BreakdownDatatable'),
);

const TREND_VIEWS = new Set([
  'lineChart',
  'areaChart',
  'barChart',
  'progressChart',
  'pieChart',
]);
const VITALS = [
  'domBuildingTime',
  'ttfb',
  'speedIndex',
  'firstContentfulPaintTime',
  'lcp',
  'cls',
];

/** Nothing came back for the window; the list kinds tell it themselves. */
function nothingInWindow(metric: any, data: any): boolean {
  if (!data) return false;
  if (metric.metricType === TIMESERIES && TREND_VIEWS.has(metric.viewType)) {
    const points: Record<string, unknown>[] = data.chart ?? [];
    return points.every((p) =>
      Object.entries(p).every(
        ([k, v]) => k === 'time' || k === 'timestamp' || !Number(v),
      ),
    );
  }
  if (metric.metricType === WEBVITALS) {
    return VITALS.every((k) => !Number(data[k]?.Avg));
  }
  if (metric.metricType === FEATURE_USAGE) {
    return !data.featureUsage?.features?.length;
  }
  // a journey from a set start point that went nowhere in the window
  if (metric.metricType === USER_PATH && Array.isArray(data.nodes)) {
    return data.nodes.length === 0 && hasRuleValue(metric.startPoint);
  }
  return false;
}

interface Props {
  metric: any;
  isSaved?: boolean;
  isPreview?: boolean;
  /** on a dashboard: a datum was drilled into, open its card */
  onDatum?: () => void;
  /** on a dashboard: open the card */
  onOpen?: () => void;
}

function WidgetChart(props: Props) {
  // the palette getters read the theme's tokens: re-render when they change
  useChartTheme();
  const { t } = useTranslation();
  const { ref, inView } = useInView({
    triggerOnce: true,
    rootMargin: '200px 0px',
  });
  const abortController = React.useRef<AbortController>(null);
  const { isSaved = false, metric } = props;
  const { dashboardStore, metricStore, filterStore, userStore } = useStore();
  const showSampling = hasSampling && userStore.isEnterprise;
  const _metric: any = props.metric;
  const [data, setData] = useState(_metric.data ?? { chart: [] });
  const { period } = dashboardStore;
  const { drillDownPeriod } = dashboardStore;
  const { drillDownFilter } = dashboardStore;
  // on a dashboard a card is drawn over the dashboard's period
  const drawnPeriod = isSaved ? period : drillDownPeriod;
  const [loading, setLoading] = useState(true);
  const [stale, setStale] = useState(false);
  const params = { density: dashboardStore.selectedDensity, rows: 5 };
  const metricParams = _metric.params;
  const prevMetricRef = useRef<any>();
  const [compData, setCompData] = useState<any>(null);
  const [enabledRows, setEnabledRows] = useState<string[]>(
    _metric.series.map((s) => s.name),
  );

  useEffect(() => {
    // a datum clicked on a dashboard: its card's chart starts drilled into it
    if (props.isPreview && _metric.metricId)
      dashboardStore.applyCarriedDrill(_metric.metricId);
    return () => {
      dashboardStore.setComparisonPeriod(null, _metric.metricId);
      dashboardStore.resetDrillDownFilter();
    };
  }, []);

  useEffect(() => {
    if (enabledRows.length !== _metric.series.length) {
      const excluded = _metric.series
        .filter((s) => !enabledRows.includes(s.name))
        .map((s) => s.name);
      metricStore.setDisabledSeries(excluded);
    } else {
      metricStore.setDisabledSeries([]);
    }
  }, [enabledRows]);

  const chartData = data?.chart;
  useEffect(() => {
    if (!chartData) return;
    const series = chartData[0]
      ? Object.keys(chartData[0]).filter(
          (key) => key !== 'time' && key !== 'timestamp',
        )
      : [];
    if (series.length) {
      setEnabledRows(series);
    }
  }, [chartData]);

  const onChartClick = (event: any) => {
    drill(event);
    if (event) props.onDatum?.();
  };

  const drill = (event: any) => {
    metricStore.setDrillDown(true);
    if (event) {
      if (Array.isArray(event)) {
        // get the filter of clicked row
        const periodTimestamps = drawnPeriod.toTimestamps();
        drillDownFilter.merge({
          filters: event,
          startTimestamp: periodTimestamps.startTimestamp,
          endTimestamp: periodTimestamps.endTimestamp,
        });
      } else {
        // get the filter of clicked chart point
        const { payload } = event.activePayload[0];
        const { timestamp } = payload;
        const periodTimestamps = getStartAndEndTimestampsByDensity(
          timestamp,
          drawnPeriod.start,
          drawnPeriod.end,
          params.density,
        );

        // Parse breakdown filters from the clicked series name
        const breakdownFilters: any[] = [];
        const breakdowns = _metric.breakdowns;
        const seriesName: string | undefined = event.seriesName;
        if (seriesName && breakdowns && breakdowns.length > 0) {
          const baseName = seriesName.startsWith('Previous ')
            ? seriesName.slice(9)
            : seriesName;
          const seriesNames: string[] = _metric.series.map((s: any) => s.name);
          let breakdownPath = '';
          for (const sName of seriesNames) {
            if (baseName.startsWith(sName + ' / ')) {
              breakdownPath = baseName.slice(sName.length + 3);
              break;
            }
          }
          if (breakdownPath) {
            const levels = breakdownPath.split(' / ');
            for (let i = 0; i < levels.length && i < breakdowns.length; i++) {
              const filterItem = filterStore.findEvent({
                name: breakdownName(breakdowns[i]),
              });
              if (filterItem) {
                filterItem.value = [levels[i]];
                breakdownFilters.push(filterItem);
              }
            }
          }
        }

        const mergeData: Record<string, any> = {
          startTimestamp: periodTimestamps.startTimestamp,
          endTimestamp: periodTimestamps.endTimestamp,
        };
        if (breakdownFilters.length > 0) {
          mergeData.filters = breakdownFilters;
        }
        drillDownFilter.merge(mergeData);
      }
    }
  };

  const loadSample = async () => {
    if (abortController.current) {
      abortController.current.abort();
    }
    const timestmaps = drillDownPeriod.toTimestamps();
    const density = dashboardStore.selectedDensity;
    const payload = isSaved
      ? { ...metricParams, density }
      : { ...params, ...timestmaps, ..._metric.toJson(), density };
    const res = await dashboardStore.fetchSampleData(
      metric,
      payload,
      isSaved,
      period,
    );
    if (res) {
      setData(res);
      setStale(false);
      setLoading(false);
    }
  };

  const depsString = JSON.stringify({
    series: _metric.series,
    excludes: _metric.excludes,
    startPoint: _metric.startPoint,
    // a journey and a retention card count differently per view
    viewType: [USER_PATH, RETENTION].includes(_metric.metricType)
      ? _metric.viewType
      : undefined,
  });
  const fetchMetricChartData = (
    metric: any,
    payload: any,
    isSaved: any,
    period: any,
    isComparison?: boolean,
  ) => {
    abortController.current = new AbortController();
    const signal = abortController.current.signal;
    setLoading(true);
    const tm = setTimeout(() => {
      setStale(true);
    }, 4000);
    dashboardStore
      .fetchMetricChartData(
        metric,
        payload,
        isSaved,
        period,
        isComparison,
        signal,
      )
      .then((res) => {
        if (isComparison) {
          setCompData(res);
        } else {
          setData(res);
        }

        clearTimeout(tm);
        setStale(false);
      })
      .finally(() => {
        setLoading(false);
      });
  };

  const debounceRequest = React.useMemo(
    () => debounce(fetchMetricChartData, 500),
    [],
  );
  useEffect(() => () => debounceRequest.cancel(), [debounceRequest]);
  const lastRequestKey = useRef<string | undefined>(undefined);
  const loadPage = () => {
    if (!inView) return;
    if (prevMetricRef.current && prevMetricRef.current.name !== _metric.name) {
      prevMetricRef.current = _metric;
      return;
    }
    const isFirstLoad = prevMetricRef.current === undefined;
    prevMetricRef.current = _metric;
    const timestmaps = drillDownPeriod.toTimestamps();
    const density = dashboardStore.selectedDensity;
    // a retention card has its first day and the days it follows (density),
    // not the window
    const retention =
      _metric.metricType === RETENTION
        ? { ..._metric.retentionWindow, density: _metric.retentionDays }
        : {};
    const payload = isSaved
      ? { ...metricParams, density, ...retention }
      : { ...params, ...timestmaps, ..._metric.toJson(), density, ...retention };
    const requestPeriod = drawnPeriod;
    // both the dependency effect and the page effect call loadPage on mount;
    // the debounce used to collapse them, the key does it now
    const requestKey = JSON.stringify([
      payload,
      requestPeriod.toTimestamps(),
      _metric.page,
      _metric.limit,
      isSaved,
    ]);
    if (requestKey === lastRequestKey.current) return;
    lastRequestKey.current = requestKey;
    if (isFirstLoad) {
      fetchMetricChartData(_metric, payload, isSaved, requestPeriod);
    } else {
      debounceRequest(_metric, payload, isSaved, requestPeriod);
    }
  };

  const loadComparisonData = () => {
    if (!dashboardStore.comparisonPeriods[_metric.metricId])
      return setCompData(null);

    // TODO: remove after backend adds support for more view types
    const payload = {
      ...params,
      ..._metric.toJson(),
    };
    fetchMetricChartData(
      _metric,
      payload,
      isSaved,
      dashboardStore.comparisonPeriods[_metric.metricId],
      true,
    );
  };
  useEffect(() => {
    if (!inView || !props.isPreview) return;
    loadComparisonData();
  }, [
    inView,
    props.isPreview,
    dashboardStore.comparisonPeriods[_metric.metricId],
    _metric.metricId,
    drillDownPeriod,
    period,
    depsString,
    dashboardStore.selectedDensity,
    _metric.metricOf,
    _metric.breakdowns,
  ]);
  useEffect(() => {
    setCompData(null);
    _metric.updateKey('page', 1);
    _metric.updateKey();
    loadPage();
  }, [
    drillDownPeriod,
    period,
    depsString,
    metric.hideExcess,
    dashboardStore.selectedDensity,
    _metric.metricType,
    _metric.metricOf,
    _metric.metricValue,
    _metric.startType,
    _metric.metricFormat,
    _metric.sortBy,
    _metric.rows,
    _metric.stepsBefore,
    _metric.stepsAfter,
    _metric.breakdowns,
    _metric.includeClickRage,
    _metric.firstSeen,
    _metric.retentionDays,
    inView,
  ]);
  useEffect(loadPage, [_metric.page]);

  const focusSeries = (seriesName: string) => {
    metricStore.setFocusedSeriesName(seriesName);
    metricStore.setDrillDown(true);
  };
  // a drill opened from a widget is over the window the widget draws
  const drawnWindow = () => {
    const ts = drawnPeriod.toTimestamps();
    return { startTimestamp: ts.startTimestamp, endTimestamp: ts.endTimestamp };
  };
  // a tile or a slice is the datum; a point's click already opened the card
  const onFocus = (seriesName: string) => {
    focusSeries(seriesName);
    if (!props.onDatum) return;
    drillDownFilter.merge(drawnWindow());
    props.onDatum();
  };

  // the users of a cohort back on a day: that day's sessions until the API
  // can narrow them to the cohort
  const onRetentionDrill = (datum: RetentionDatum) => {
    // a point of the line is no one date: its users' whole window
    const start = addDays(datum.cohort, datum.day);
    const window = datum.period
      ? _metric.retentionWindow
      : { startTimestamp: start, endTimestamp: addDays(start, 1) - 1 };
    dashboardStore.setDrillDatum({ key: datum.key, label: datum.label });
    drillDownFilter.merge({ filters: [], page: 1, ...window });
    metricStore.setDrillDown(true);
    props.onDatum?.();
  };

  // a custom event the catalogue lacks has no filter: no drill, or the list
  // would show sessions without it under its name
  const canDrillFeature = (f: FeatureUsageItem) =>
    f.kind !== 'event' ||
    filterStore
      .getCurrentProjectFilters()
      .some((c: any) => c.isEvent && !c.autoCaptured && c.name === f.name);
  // a page by its path, a click by its label: the event's default property
  const featureFilters = async (f: FeatureUsageItem) => {
    if (f.kind === 'event') {
      return [filterStore.findEvent({ name: f.name, autoCaptured: false })];
    }
    const event = filterStore.findEvent({
      name: f.kind === 'page' ? FilterKey.LOCATION : FilterKey.CLICK,
      autoCaptured: true,
    });
    const properties = await filterStore
      .getEventFilters(event.id!)
      .catch(() => []);
    const where = properties.find((p) => p.defaultProperty);
    if (!where) return null;
    event.filters = [
      new FilterItem({ ...where, operator: 'is', value: [f.name] }),
    ];
    return [event];
  };
  const onFeatureDrill = async (f: FeatureUsageItem) => {
    if (!canDrillFeature(f)) return;
    const filters = await featureFilters(f);
    if (!filters) return;
    dashboardStore.setDrillDatum({ key: f.name, label: f.name });
    drillDownFilter.merge({ filters, page: 1, ...drawnWindow() });
    metricStore.setDrillDown(true);
    props.onDatum?.();
  };
  const setFeatureKinds = (kinds: FeatureKind[]) => {
    _metric.update({ metricValue: kinds });
    _metric.updateKey('hasChanged', true);
  };

  const onJourneyClick = (filters: any) => {
    dashboardStore.drillDownFilter.merge({
      filters,
      page: 1,
      ...(props.onDatum ? drawnWindow() : {}),
    });
    props.onDatum?.();
  };

  const renderChart = React.useCallback(() => {
    const { metricType, metricOf } = _metric;
    const { viewType } = _metric;
    const metricWithData = { ..._metric, data };

    if (metricType === FUNNEL) {
      if (viewType === 'table') {
        return (
          <FunnelTable metric={_metric} data={data} compData={compData} />
        );
      }
      if (viewType === 'metric') {
        const values: {
          value: number;
          compData?: number;
          series: string;
          valueLabel?: string;
        }[] = [
          {
            value: data.funnel.totalConversionsPercentage,
            compData: compData
              ? compData.funnel.totalConversionsPercentage
              : undefined,
            series: 'Dynamic',
            valueLabel: '%',
          },
        ];

        return (
          <BugNumChart
            values={values}
            hideLegend
            label={t('Conversion')}
          />
        );
      }

      return (
        <FunnelWidget
          metric={_metric}
          data={data}
          compData={compData}
          isWidget={isSaved}
          drillPeriod={drawnPeriod}
          onDrill={props.onDatum}
          onOpen={props.onOpen}
        />
      );
    }

    if (metricType === 'predefined' || metricType === ERRORS) {
      const defaultMetric =
        _metric.data.chart && _metric.data.chart.length === 0
          ? metricWithData
          : metric;
      return (
        <WidgetPredefinedChart
          metric={defaultMetric}
          data={data}
          predefinedKey={_metric.metricOf}
        />
      );
    }

    if (metricType === TIMESERIES) {
      const labels = {
        sessionCount: t('Number of Sessions'),
        eventCount: t('Number of Events'),
        userCount: t('Number of Users'),
      };
      const topN = metricStore.breakdownTopN;
      const chartData = { ...data };
      chartData.namesMap = Array.isArray(chartData.namesMap)
        ? chartData.namesMap.map((n) => (enabledRows.includes(n) ? n : null))
        : chartData.namesMap;

      // Filter chart lines by breakdown selection (or fall back to topN)
      const breakdownSel = metricStore.breakdownSelection;
      if (
        Object.keys(breakdownSel).length > 0 &&
        Array.isArray(chartData.namesMap)
      ) {
        const seriesNames: string[] = _metric.series.map((s: any) => s.name);
        chartData.namesMap = chartData.namesMap.map((n: string | null) => {
          if (n == null) return null;
          const isPrevious = n.startsWith('Previous ');
          const baseName = isPrevious ? n.slice(9) : n;
          let breakdownPath = baseName;
          for (const sName of seriesNames) {
            if (baseName === sName) {
              breakdownPath = '';
              break;
            }
            if (baseName.startsWith(sName + ' / ')) {
              breakdownPath = baseName.slice(sName.length + 3);
              break;
            }
          }
          if (!breakdownPath) return n;
          const levels = breakdownPath.split(' / ');
          for (let i = 0; i < levels.length; i++) {
            const parentPath = levels.slice(0, i).join(' / ');
            const sel = breakdownSel[parentPath];
            if (sel !== undefined && sel !== null && !sel.includes(levels[i])) {
              return null;
            }
          }
          return n;
        });
      } else if (topN > 0 && Array.isArray(chartData.namesMap)) {
        // Fallback to topN if selection not yet initialised
        let kept = 0;
        chartData.namesMap = chartData.namesMap.map((n: string | null) => {
          if (n == null) return null;
          kept++;
          return kept <= topN ? n : null;
        });
      }

      const compDataCopy = { ...compData };
      compDataCopy.namesMap = Array.isArray(compDataCopy.namesMap)
        ? compDataCopy.namesMap.map((n) => {
            const baseName = n?.replace(/^Previous\s+/, '');
            return chartData.namesMap?.includes(baseName) ? n : null;
          })
        : compDataCopy.namesMap;

      if (
        viewType === 'lineChart' ||
        viewType === 'areaChart' ||
        viewType === 'barChart' ||
        viewType === 'progressChart' ||
        viewType === 'pieChart'
      ) {
        return (
          <TrendChart
            viewType={viewType}
            inGrid={!props.isPreview}
            data={chartData}
            compData={compDataCopy}
            onSeriesFocus={
              viewType === 'progressChart' || viewType === 'pieChart'
                ? onFocus
                : focusSeries
            }
            onClick={onChartClick}
            height={240}
            label={
              _metric.metricOf ? labels[_metric.metricOf] : labels.sessionCount
            }
          />
        );
      }
      if (viewType === 'progress') {
        return (
          <CustomMetricPercentage
            inGrid={!props.isPreview}
            data={data[0]}
            label={
              _metric.metricOf ? labels[_metric.metricOf] : labels.sessionCount
            }
          />
        );
      }
      if (viewType === 'table') {
        return null;
      }
      if (viewType === 'metric') {
        const values: { value: number; compData?: number; series: string }[] =
          [];
        for (let i = 0; i < data.namesMap.length; i++) {
          if (!data.namesMap[i]) {
            continue;
          }

          values.push({
            value: data.chart.reduce(
              (acc, curr) => acc + curr[data.namesMap[i]],
              0,
            ),
            compData: compData
              ? compData.chart.reduce(
                  (acc, curr) => acc + curr[compData.namesMap[i]],
                  0,
                )
              : undefined,
            series: data.namesMap[i],
          });
        }

        return (
          <BugNumChart
            values={values}
            onSeriesFocus={onFocus}
            label={
              _metric.metricOf ? labels[_metric.metricOf] : labels.sessionCount
            }
          />
        );
      }
    }

    if (metricType === TABLE) {
      if (metricOf === FilterKey.SESSIONS) {
        return (
          <CustomMetricTableSessions
            metric={_metric}
            data={data}
            isEdit={!isSaved}
            inGrid={!props.isPreview}
          />
        );
      }
      if (metricOf === FilterKey.ERRORS) {
        return (
          <CustomMetricTableErrors
            metric={_metric}
            data={data}
            inGrid={!props.isPreview}
            isEdit={!isSaved}
          />
        );
      }
      if (viewType === TABLE) {
        return (
          <SessionsBy
            metric={_metric}
            data={data}
            onClick={onChartClick}
            inGrid={!props.isPreview}
          />
        );
      }
    }
    if (metricType === HEATMAP) {
      if (!props.isPreview) {
        return _metric.thumbnail ? (
          <PageThumbnail
            thumbnail={_metric.thumbnail}
            points={data?.points}
            scroll={data?.scroll}
          />
        ) : (
          <NoDataInWindow inGrid />
        );
      }
      return <ClickMapCard />;
    }

    if (metricType === INSIGHTS) {
      return (
        <InsightsCard data={data} inGrid={!props.isPreview} />
      );
    }

    if (metricType === USER_PATH && data) {
      if (viewType === 'sunburst' && Array.isArray(data)) {
        const isUngrouped = props.isPreview
          ? !(_metric.hideExcess ?? true)
          : false;
        const height = props.isPreview ? 550 : 240;
        return (
          <LargerScreenOnly what={t('The journey chart')}>
            <SunBurstChart
              height={height}
              data={data}
              inGrid={!props.isPreview}
              onChartClick={onJourneyClick}
              isUngrouped={isUngrouped}
            />
          </LargerScreenOnly>
        );
      }
      if (viewType === 'lineChart' && data.links) {
        const isUngrouped = props.isPreview
          ? !(_metric.hideExcess ?? true)
          : false;
        const height = props.isPreview ? 550 : 240;
        const getFilter = (name: string) => filterStore.findEvent({ name });
        return (
          <LargerScreenOnly what={t('The journey chart')}>
            <SankeyChart
              height={height}
              data={data}
              inGrid={!props.isPreview}
              onChartClick={onJourneyClick}
              isUngrouped={isUngrouped}
              getFilter={getFilter}
              drilldownFilter={dashboardStore.drillDownFilter.filters}
            />
          </LargerScreenOnly>
        );
      }
    }

    if (metricType === RETENTION && data.retention) {
      return (
        <RetentionChart
          retention={data.retention}
          view={viewType === 'lineChart' ? 'lineChart' : 'cohorts'}
          inGrid={!props.isPreview}
          onDrill={onRetentionDrill}
          selected={dashboardStore.drillDatum?.key}
        />
      );
    }
    if (metricType === FEATURE_USAGE && data.featureUsage) {
      return (
        <FeatureUsageChart
          features={data.featureUsage.features}
          view={viewType === 'intensity' ? 'intensity' : 'scatter'}
          kinds={_metric.metricValue}
          onKinds={props.isPreview ? setFeatureKinds : undefined}
          inGrid={!props.isPreview}
          onDrill={onFeatureDrill}
          canDrill={canDrillFeature}
          selected={dashboardStore.drillDatum?.key}
        />
      );
    }
    if (metricType === WEBVITALS) {
      return (
        <WebVitalsChart
          inGrid={!props.isPreview}
          data={data}
          onFocus={onChartClick}
        />
      );
    }
    console.log('Unknown metric type', metricType);
    return (
      <div>
        {t('Unknown metric type')} {metricType}
      </div>
    );
  }, [
    data,
    compData,
    enabledRows,
    _metric,
    metricStore.breakdownTopN,
    metricStore.breakdownSelection,
    dashboardStore.drillDatum,
  ]);

  const showTable =
    _metric.metricType === TIMESERIES &&
    (props.isPreview || _metric.viewType === TABLE);

  const mergedBreakdownData = React.useMemo(() => {
    if (!data?.breakdownData) return null;
    if (!compData?.breakdownData) return data.breakdownData;

    const curTs = new Set<string>();
    Object.values(data.breakdownData).forEach((d) =>
      collectTimestamps(d, curTs),
    );
    const compTs = new Set<string>();
    Object.values(compData.breakdownData).forEach((d) =>
      collectTimestamps(d, compTs),
    );

    const curArr = Array.from(curTs).sort((a, b) => Number(a) - Number(b));
    const compArr = Array.from(compTs).sort((a, b) => Number(a) - Number(b));
    const tsMap: Record<string, string> = {};
    compArr.forEach((ts, i) => {
      if (curArr[i]) tsMap[ts] = curArr[i];
    });

    const remapped = Object.fromEntries(
      Object.entries(compData.breakdownData).map(([k, v]) => [
        `Previous ${k}`,
        remapTimestamps(v, tsMap),
      ]),
    );
    return { ...data.breakdownData, ...remapped };
  }, [data?.breakdownData, compData?.breakdownData]);

  // the top N the selection was last built for; checkboxes refine it after
  const selectedFor = React.useRef<number | null>(null);

  React.useEffect(() => {
    selectedFor.current = null;
    metricStore.clearBreakdownSelection();
  }, [_metric.breakdowns]);

  React.useEffect(() => {
    const topN = metricStore.breakdownTopN;
    if (!mergedBreakdownData || selectedFor.current === topN) return;
    const depth = Math.max(
      0,
      ...Object.values(mergedBreakdownData).map((d) =>
        getDepth(d as NestedData),
      ),
    );
    if (depth === 0) return;
    selectedFor.current = topN;
    metricStore.setBreakdownSelection(
      selectTopLeaves(buildLevelTree(mergedBreakdownData), depth, topN),
    );
  }, [mergedBreakdownData, metricStore.breakdownTopN]);

  // a loaded heatmap stays mounted while it refetches: the same definition picks
  // the same session, so its replay doesn't have to download again
  const keepHeatmap =
    _metric.metricType === HEATMAP && !!_metric.data?.sessionId;
  const refetching = loading && keepHeatmap;

  return (
    <div ref={ref}>
      {loading && !keepHeatmap ? (
        <ChartLoading
          slow={stale}
          onSample={showSampling ? () => void loadSample() : undefined}
        />
      ) : (
        <div
          className={refetching ? 'm-chart-refetch' : undefined}
          aria-busy={refetching || undefined}
        >
          <Suspense fallback={<Loader loading style={{ height: '240px' }} />}>
            {nothingInWindow(_metric, data) ? (
              <NoDataInWindow inGrid={!props.isPreview} />
            ) : (
              renderChart()
            )}
            {showTable &&
            mergedBreakdownData &&
            Object.keys(mergedBreakdownData).length > 0 ? (
              <BreakdownDatatable
                data={mergedBreakdownData}
                breakdownLabels={_metric.breakdowns}
                inBuilder={props.isPreview}
                metric={_metric}
              />
            ) : null}
          </Suspense>
          {refetching ? (
            <div className="m-chart-refetch__veil">
              <ChartLoading
                height={0}
                slow={stale}
                onSample={showSampling ? () => void loadSample() : undefined}
              />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

export default observer(WidgetChart);
