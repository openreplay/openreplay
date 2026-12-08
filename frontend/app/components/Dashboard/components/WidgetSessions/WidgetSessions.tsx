import { Button } from '@/ui/actions/button';
import { MenuButton } from '@/ui/actions/menu-button';
import { Chip } from '@/ui/data/Chip';
import { EmptyState } from '@/ui/feedback/EmptyState';
import { SkeletonRows } from '@/ui/feedback/SkeletonRows';
import { ListFooter } from '@/ui/layout/ListFooter';
import { PagePanel } from '@/ui/layout/PageCard';
import {
  getRowsPerPage,
  setRowsPerPage,
  useRowsPerPage,
} from '@/ui/layout/rows-per-page';
import { toast } from '@/ui/overlays/toast';
import { FilterKey } from 'Types/filter/filterType';
import { DateTime } from 'luxon';
import { observer } from 'mobx-react-lite';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  FEATURE_USAGE,
  FUNNEL,
  RETENTION,
  TABLE,
  USER_PATH,
} from 'App/constants/card';
import { CUSTOM_RANGE } from 'App/dateRange';
import { useStore } from 'App/mstore';
import { dayName } from 'App/mstore/types/retention';
import { sessions as sessionsRoute, withSiteId } from 'App/routes';
import { useHistory } from 'App/routing';
import Session from 'App/types/session/session';
import { debounce } from 'App/utils';
import { hasRuleValue } from 'App/utils/hasRuleValue';
import { windowPhrase } from 'App/utils/windowPhrase';

import {
  type SessionField,
  SessionsTable,
} from 'Shared/SessionsTable/SessionsTable';
import { useOpenSession } from 'Shared/SessionsTable/useOpenSession';

import { checkIsSingleSeries } from '../WidgetForm/WidgetFormNew';

const getListSessionsBySeries = (
  data: {
    sessions: Session[];
    total: number;
    seriesId: string;
    seriesName: string;
  }[],
  seriesId: string,
) => {
  const result = data.reduce(
    (acc, { sessions, total, seriesId: id, seriesName }) => {
      const ids = new Set(acc.sessions.map((s) => s.sessionId));
      const newSessions = sessions.filter((s) => !ids.has(s.sessionId));
      if (seriesId === 'all' || [seriesName, id].includes(seriesId)) {
        acc.sessions.push(...newSessions);
        if ([seriesName, id].includes(seriesId))
          acc.total = total - (sessions.length - newSessions.length);
      }
      return acc;
    },
    { sessions: [], total: 0 } as { sessions: Session[]; total: number },
  );
  if (seriesId === 'all')
    result.total = Math.max(...data.map((d) => d.total), 0);

  result.sessions.sort((a, b) => b.startTs - a.startTs);
  return result;
};

// the rows whose drill is a Sessions search too
const OPENABLE = new Set<string>([
  FilterKey.LOCATION,
  FilterKey.FETCH,
  FilterKey.USER_COUNTRY,
  FilterKey.USER_BROWSER,
  FilterKey.USER_DEVICE,
  FilterKey.USERID,
]);

function WidgetSessions() {
  const { t } = useTranslation();
  const { open, hover } = useOpenSession();
  const history = useHistory();
  const {
    dashboardStore,
    metricStore,
    sessionStore,
    filterStore,
    searchStore,
    projectsStore,
  } = useStore();
  const pageSize = useRowsPerPage();
  const listRef = useRef<HTMLDivElement>(null);
  const requestSeq = useRef(0);

  const [activeSeries, setActiveSeries] = useState('all');
  const [seriesOptions, setSeriesOptions] = useState([
    { label: t('All'), value: 'all' },
  ]);
  const [data, setData] = useState<
    {
      sessions: Session[];
      total: number;
      seriesId: string;
      seriesName: string;
    }[]
  >([]);
  const [loading, setLoading] = useState(false);

  const filter = dashboardStore.drillDownFilter;
  const datum = dashboardStore.drillDatum;
  const widget = metricStore.instance;
  // a retention card lists its window until a datum is drilled into
  const cohortWindow = widget.metricType === RETENTION && !datum;
  const isSingleSeries = checkIsSingleSeries(widget);
  const focused = metricStore.focusedSeriesName;

  const startTime = DateTime.fromMillis(filter.startTimestamp).toFormat(
    'LLL dd, yyyy HH:mm',
  );
  const endTime = DateTime.fromMillis(filter.endTimestamp).toFormat(
    'LLL dd, yyyy HH:mm',
  );

  const hasFilters =
    filter.filters.length > 0 ||
    !!datum ||
    filter.startTimestamp !== dashboardStore.drillDownPeriod.start ||
    filter.endTimestamp !== dashboardStore.drillDownPeriod.end;

  const filterText = useMemo(() => {
    if (!filter.filters.length) return '';

    const firstFilter = filter.filters[0];

    // 1. Screen resolution - use displayValue
    const hasScreenResolutionFilters = filter.filters.some(
      (f) =>
        f.name === FilterKey.SCREEN_WIDTH || f.name === FilterKey.SCREEN_HEIGHT,
    );

    if (hasScreenResolutionFilters) {
      const filterWithDisplay = filter.filters.find(
        (f) => (f as any).displayValue,
      );
      if (filterWithDisplay) {
        return (filterWithDisplay as any).displayValue;
      }
    }

    // 2. Event filter - get value from sub-filters
    if (
      (firstFilter as any).isEvent &&
      (firstFilter as any).filters?.length > 0
    ) {
      const subFilterWithValue = (firstFilter as any).filters.find(
        (f: any) => f.value && f.value.length > 0,
      );
      if (subFilterWithValue) {
        return subFilterWithValue.value[0] || '';
      }
    }

    // 3. Regular filter - use value directly
    return firstFilter?.value?.[0] || '';
  }, [filter.filters]);

  useEffect(() => {
    if (widget.series) {
      const opts = widget.series.map((item) => ({
        label: item.name,
        value: item.seriesId ?? item.name,
      }));
      setSeriesOptions([{ label: t('All'), value: 'all' }, ...opts]);
    }
  }, [widget.series, t]);

  const filteredSessions = useMemo(
    () => getListSessionsBySeries(data, activeSeries),
    [data, activeSeries],
  );

  const fetchSessions = useCallback(
    (metricId, flt) => {
      const seq = ++requestSeq.current;
      const isDrilldown = !!flt.isDrilldown;
      if (
        !isDrilldown &&
        widget.metricType === FUNNEL &&
        !flt.series?.[0]?.filter?.filters?.some((f: any) => f.isEvent)
      ) {
        setLoading(false);
        return setData([]);
      }

      setLoading(true);
      const { isDrilldown: _omit, ...rest } = flt;
      const params = { ...rest, filters: [...(flt.filters || [])] };
      if (widget.metricType === TABLE && widget.metricOf === 'REQUEST') {
        const reqFilter = filterStore.findEvent({ name: FilterKey.REQUEST });
        if (reqFilter) {
          params.filters.push(reqFilter);
        }
      }
      if (isDrilldown) {
        delete params.series;
      } else if (!params.series?.length) {
        params.series = widget.series.map((s) => s.toJson());
      }

      widget
        .fetchSessions(metricId, params)
        .then((res) => {
          if (seq !== requestSeq.current) return;
          setData(res ?? []);
          if (metricStore.drillDown) {
            toast.info(t('Sessions refreshed!'));
            listRef.current?.scrollIntoView({ behavior: 'smooth' });
            metricStore.setDrillDown(false);
          }
        })
        .catch((e) => {
          if (seq !== requestSeq.current) return;
          setData([]);
          console.error(e);
          toast.error(t('Failed to refresh sessions, try again later.'));
        })
        .finally(() => {
          if (seq === requestSeq.current) setLoading(false);
        });
    },
    [widget, metricStore, t],
  );

  const debounceSessions = useMemo(
    () => debounce(fetchSessions, 1000),
    [fetchSessions],
  );
  // cancelled on unmount only: a new widget instance must not drop a fetch
  // queued just before it
  const debounceRef = useRef(debounceSessions);
  useEffect(() => {
    debounceRef.current = debounceSessions;
  }, [debounceSessions]);
  useEffect(() => () => debounceRef.current.cancel(), []);

  // the series the list stands for: the focused one, less the hidden ones
  const listedSeries = () => {
    const base = focused
      ? widget.series.filter(
          (s) => s.name === focused || focused.startsWith(s.name + ' / '),
        )
      : widget.series;
    return metricStore.disabledSeries.length
      ? base.filter((s) => !metricStore.disabledSeries.includes(s.name))
      : base;
  };

  const filterDeps = widget.series
    .flatMap((s) => s.filter.filters.map((f) => JSON.stringify(f)))
    .join('$');
  const loadData = () => {
    const seriesJson = listedSeries().map((s) => s.toJson());
    const hasDrilldown = filter.filters.length > 0;

    // a journey's start point lives on the card, not in its series
    if (
      widget.metricType === USER_PATH &&
      !hasDrilldown &&
      seriesJson[0] &&
      hasRuleValue(widget.startPoint)
    ) {
      seriesJson[0].filter.filters = [
        widget.startPoint!.toJson(),
        ...seriesJson[0].filter.filters,
      ];
    }

    // the features picked live on the card: sessions that used any of them
    if (
      widget.metricType === FEATURE_USAGE &&
      !hasDrilldown &&
      seriesJson[0] &&
      widget.featureTags.length
    ) {
      seriesJson[0].filter = widget.toJson().series[0].filter;
    }

    const isFunnel = widget.metricType === FUNNEL;

    let finalFilters = filter.filters;
    let finalSeries: any[] = seriesJson;
    let isDrilldownRequest = false;

    if (hasDrilldown) {
      if (isFunnel && seriesJson.length > 0) {
        finalSeries = [
          {
            ...seriesJson[0],
            filter: {
              ...seriesJson[0].filter,
              filters: filter.filters.map((f) => f.toJson()),
              eventsOrder: 'then',
            },
          },
        ];
        finalFilters = [];
      } else {
        const seriesFilters = seriesJson.flatMap(
          (s) => s.filter?.filters || [],
        );
        finalFilters = [...filter.filters, ...seriesFilters];
        finalSeries = [];
        isDrilldownRequest = true;
      }
    }

    debounceSessions(widget.metricId, {
      ...filter,
      ...(cohortWindow ? widget.retentionWindow : {}),
      filters: finalFilters,
      series: finalSeries,
      isDrilldown: isDrilldownRequest,
      metricType: widget.metricType,
      metricOf: widget.metricOf,
      page: metricStore.sessionsPage,
      limit: getRowsPerPage(),
    });
  };

  const filterStr = JSON.stringify(filter.filters ?? []);
  useEffect(() => {
    changePage(1);
  }, [
    filter.startTimestamp,
    filter.endTimestamp,
    filter.filters.length,
    filterStr,
    widget.series.length,
    filterDeps,
    focused,
    widget.startPoint,
    metricStore.disabledSeries.length,
    datum?.key,
    widget.firstSeen,
    widget.retentionDays,
    widget.featureTags.join(),
  ]);

  useEffect(() => {
    metricStore.setFocusedSeriesName(
      activeSeries === 'all'
        ? null
        : (seriesOptions.find((o) => o.value === activeSeries)?.label ?? null),
      false,
    );
  }, [activeSeries, metricStore, seriesOptions]);
  useEffect(() => {
    if (!focused) {
      setActiveSeries('all');
    } else {
      setActiveSeries(
        focused
          ? (seriesOptions.find(
              (o) => o.label === focused || focused.startsWith(o.label + ' / '),
            )?.value ?? 'all')
          : 'all',
      );
    }
  }, [focused, seriesOptions]);

  // a drilled row says what the list is
  const drilledRow =
    widget.metricType === TABLE && filter.filters.length > 0 && filterText
      ? String(filterText)
      : null;
  // the drilled row's share of the card's sessions, as its bar draws it
  const drilledProgress: number | null = drilledRow
    ? ((widget.data?.values ?? []).find((r: any) => r.name === drilledRow)
        ?.progress ?? null)
    : null;
  const drillTitle = (value: string) => {
    switch (widget.metricOf) {
      case FilterKey.LOCATION:
        return t('Sessions that visited {{value}}', { value });
      case FilterKey.USER_COUNTRY:
        return t('Sessions from {{value}}', { value });
      case FilterKey.USER_BROWSER:
      case FilterKey.USER_DEVICE:
        return t('Sessions on {{value}}', { value });
      case FilterKey.USERID:
        return t('Sessions by {{value}}', { value });
      case FilterKey.REFERRER:
        return value === 'direct'
          ? t('Sessions that came direct')
          : t('Sessions referred by {{value}}', { value });
      case FilterKey.RESOLUTIONS:
        return t('Sessions at {{value}}', { value });
      case FilterKey.FETCH:
        return t('Sessions that called {{value}}', { value });
      default:
        return t('Sessions with {{value}}', { value });
    }
  };
  const openInSessions = () => {
    // a drill is built bare (name and value): the rule takes its catalogue entry
    const catalogue = filterStore.getCurrentProjectFilters();
    const named = (f: any) => {
      const c = catalogue.find(
        (x) => x.name === f.name && !!x.isEvent === !!f.isEvent,
      );
      return c
        ? { ...c, ...f, displayName: f.displayName ?? c.displayName }
        : f;
    };
    // the list's whole search: the row, the card's own rules, its window
    const rules = [
      ...filter.filters,
      ...listedSeries().flatMap((s) => s.toJson().filter.filters ?? []),
    ];
    searchStore.clearSearch();
    searchStore.edit({
      startDate: filter.startTimestamp,
      endDate: filter.endTimestamp,
      rangeValue: CUSTOM_RANGE,
    });
    rules.forEach((f: any) =>
      searchStore.addFilter({ ...named(f), filters: f.filters?.map(named) }),
    );
    history.push(
      withSiteId(sessionsRoute(), projectsStore.getSiteId().siteId!),
    );
  };

  const clearFilters = () => {
    dashboardStore.resetDrillDownFilter();
    metricStore.setFocusedSeriesName(null, false);
    setActiveSeries('all');
    changePage(1);
  };

  const changePage = (page: number) => {
    metricStore.updateKey('sessionsPage', page);
    loadData();
  };

  return (
    <div ref={listRef}>
      <PagePanel
        head={
          <>
            <span className="m-pa__head-title">
              {drilledRow ? drillTitle(drilledRow) : t('Sessions')}
            </span>
            <span className="m-cardp__between">
              {drilledRow && !loading
                ? `${t('{{n}} sessions', {
                    n: filteredSessions.total.toLocaleString(),
                    count: filteredSessions.total,
                  })} · `
                : ''}
              {drilledRow && !loading && drilledProgress != null
                ? `${t('{{share}} of the card', {
                    share: drilledProgress >= 1 ? `${drilledProgress}%` : '<1%',
                  })} · `
                : ''}
              {cohortWindow
                ? t('from {{day}}, followed for {{n}} days', {
                    day: dayName(widget.firstSeen),
                    n: widget.retentionDays,
                  })
                : t('between {{start}} and {{end}}', {
                    start: startTime,
                    end: endTime,
                  })}
            </span>
            {hasFilters ? (
              <span className="m-cardp__drill">
                <Chip
                  kind="tag"
                  onRemove={clearFilters}
                  removeLabel={t('Clear drilldown')}
                >
                  {datum?.label ||
                    (widget.metricType === 'table' && filterText) ||
                    t('Drilldown')}
                </Chip>
              </span>
            ) : null}
            {drilledRow && OPENABLE.has(widget.metricOf) ? (
              <Button variant="subtle" size="sm" onClick={openInSessions}>
                {t('Open in Sessions')}
              </Button>
            ) : null}
            {isSingleSeries ? null : (
              <div className="m-page__controls">
                <MenuButton
                  ariaLabel={t('Filter by series')}
                  label={`${t('Filter by series')} · ${
                    seriesOptions.find((o) => o.value === activeSeries)
                      ?.label ?? t('All')
                  }`}
                  value={activeSeries}
                  onChange={setActiveSeries}
                  options={seriesOptions}
                  align="end"
                />
              </div>
            )}
          </>
        }
      >
        {loading && filteredSessions.sessions.length === 0 ? (
          <SkeletonRows rows={4} columns={[24, 16, 16, 28, 16]} />
        ) : filteredSessions.sessions.length === 0 ? (
          <EmptyState
            className="m-cardp__none"
            mark="calendar"
            title={
              cohortWindow
                ? t('No sessions from {{day}}', {
                    day: dayName(widget.firstSeen),
                  })
                : t('No sessions {{window}}', {
                    window: windowPhrase(t, dashboardStore.drillDownPeriod),
                  })
            }
            hint={t(
              'Sessions that match the definition are listed here as they are recorded.',
            )}
          />
        ) : (
          <>
            <SessionsTable
              rows={filteredSessions.sessions}
              fields={CARD_FIELDS}
              onOpen={open}
              onHover={hover}
            />
            <ListFooter
              page={metricStore.sessionsPage}
              pageSize={pageSize}
              total={filteredSessions.total}
              noun={(count, n) => t('{{n}} sessions', { count, n })}
              onPage={changePage}
              onPageSize={(n) => {
                setRowsPerPage(n);
                changePage(1);
              }}
            />
          </>
        )}
      </PagePanel>
    </div>
  );
}

const CARD_FIELDS: readonly SessionField[] = [
  'started',
  'duration',
  'events',
  'pages',
  'location',
  'device',
];

export default observer(WidgetSessions);
