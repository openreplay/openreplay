import { isScrollMapData } from '@/components/Dashboard/Widgets/CustomMetricsWidgets/ClickMapCard/scrollReach';
import { defaultDensity } from '@/components/Dashboard/components/WidgetDateRange/RangeGranularity';
import {
  FEATURE_USAGE,
  HEATMAP,
  HEATMAP_CLICKS,
  HEATMAP_SCROLL_MAP,
  RETENTION,
} from '@/constants/card';
import { CUSTOM_RANGE } from '@/dateRange';
import { toast } from '@/ui/overlays/toast';
import Period, { LAST_24_HOURS } from 'Types/app/period';
import { makeAutoObservable, reaction, runInAction } from 'mobx';

import { sessionStore, userStore } from 'App/mstore';
import {
  dashboardService,
  metricService,
  productCardsService,
} from 'App/services';
import { getRE } from 'App/utils';

import Dashboard from './types/dashboard';
import Filter from './types/filter';
import Widget from './types/widget';

export type DashboardScope = 'all' | 'team' | 'mine';
export type DrillDatum = { key: string; label: string };

interface DashboardFilter {
  query?: string;
  scope?: DashboardScope;
}

export default class DashboardStore {
  siteId: any = null;
  dashboards: Dashboard[] = [];
  selectedDashboard: Dashboard | null = null;
  dashboardInstance: Dashboard = new Dashboard();
  selectedWidgets: Widget[] = [];
  currentWidget: Widget = new Widget();
  widgets: Widget[] = [];
  period: Record<string, any> = Period({ rangeName: LAST_24_HOURS });
  drillDownFilter: Filter = new Filter();
  /** a datum clicked on a dashboard widget: its card opens drilled into it */
  carriedDrill: {
    metricId: string;
    filters: any[];
    startTimestamp: number;
    endTimestamp: number;
    datum: DrillDatum | null;
  } | null = null;
  /** the point, cell or feature a drill stands for, where no filter names it */
  drillDatum: DrillDatum | null = null;
  drillDownPeriod: Record<string, any> = Period({ rangeName: LAST_24_HOURS });
  selectedDensity: number = 7;
  comparisonPeriods: Record<string, any> = {};
  startTimestamp: number = 0;
  endTimestamp: number = 0;
  pendingRequests: number = 0;
  filter: DashboardFilter = { scope: 'all', query: '' };
  // Metrics
  metricsPage: number = 1;
  metricsSearch: string = '';
  // Loading states
  isLoading: boolean = false;
  isSaving: boolean = false;
  isDeleting: boolean = false;
  fetchingDashboard: boolean = false;
  sessionsLoading: boolean = false;
  showAlertModal: boolean = false;
  // Pagination
  page: number = 1;
  pageSize: number = 10;
  sort: any = { by: 'desc' };

  constructor() {
    makeAutoObservable(this);

    this.resetDrillDownFilter();

    this.createDensity(this.period.getDuration());
    reaction(
      () => this.period,
      (period) => {
        this.createDensity(period.getDuration());
      },
    );
  }

  resetDensity = () => {
    this.createDensity(this.period.getDuration());
  };

  createDensity = (duration: number) => {
    this.setDensity(defaultDensity(duration));
  };

  setDensity = (density: number) => {
    this.selectedDensity = density;
  };

  carryDrill(metricId: string | number) {
    const f = this.drillDownFilter;
    this.carriedDrill = {
      metricId: String(metricId),
      filters: [...f.filters],
      startTimestamp: f.startTimestamp,
      endTimestamp: f.endTimestamp,
      datum: this.drillDatum,
    };
  }

  /** the drill carried to this card, once */
  applyCarriedDrill(metricId: string | number) {
    const carried = this.carriedDrill;
    // a placeholder chart of another card waits for the right one
    if (!carried || carried.metricId !== String(metricId)) return;
    this.carriedDrill = null;
    this.drillDatum = carried.datum;
    this.drillDownFilter.merge({
      filters: carried.filters,
      startTimestamp: carried.startTimestamp,
      endTimestamp: carried.endTimestamp,
      page: 1,
    });
  }

  dropCarriedDrill() {
    this.carriedDrill = null;
  }

  setDrillDatum(datum: DrillDatum | null) {
    this.drillDatum = datum;
  }

  resetDrillDownFilter() {
    this.drillDownFilter = new Filter();
    this.drillDatum = null;

    // back to previous
    const timeStamps = this.drillDownPeriod.toTimestamps();
    this.drillDownFilter.updateKey('startTimestamp', timeStamps.startTimestamp);
    this.drillDownFilter.updateKey('endTimestamp', timeStamps.endTimestamp);
    this.updateKey('metricsPage', 1);
  }

  isMine = (d: Dashboard) =>
    d.ownerEmail ? d.ownerEmail === userStore.account.email : !d.isPublic;

  inScope = (d: Dashboard, scope: DashboardScope = 'all') =>
    scope === 'all' ? true : scope === 'team' ? d.isPublic : this.isMine(d);

  get queriedList() {
    const filterRE = this.filter.query ? getRE(this.filter.query, 'i') : null;
    if (!filterRE) return this.dashboards;
    return this.dashboards.filter((dashboard) =>
      // @ts-ignore
      ['name', 'owner', 'description'].some((key) =>
        filterRE.test(dashboard[key]),
      ),
    );
  }

  get scopeCounts(): Record<DashboardScope, number> {
    const list = this.queriedList;
    return {
      all: list.length,
      team: list.filter((d) => this.inScope(d, 'team')).length,
      mine: list.filter((d) => this.inScope(d, 'mine')).length,
    };
  }

  get filteredList() {
    return this.queriedList
      .filter((dashboard) => this.inScope(dashboard, this.filter.scope))
      .sort((a, b) =>
        this.sort.by === 'desc'
          ? b.createdAt - a.createdAt
          : a.createdAt - b.createdAt,
      );
  }

  initDashboard(dashboard?: Dashboard) {
    this.dashboardInstance = dashboard
      ? new Dashboard().fromJson(dashboard)
      : new Dashboard();
    this.selectedWidgets = [];
  }

  updateKey(key: string, value: any) {
    // @ts-ignore
    this[key] = value;
  }

  listFetched = false;
  fetchList(): Promise<any> {
    this.isLoading = true;

    return dashboardService
      .getDashboards()
      .then((list: any) => {
        runInAction(() => {
          this.dashboards = list.map((d: Record<string, any>) =>
            new Dashboard().fromJson(d),
          );
        });
      })
      .finally(() => {
        runInAction(() => {
          this.listFetched = true;
          this.isLoading = false;
        });
      });
  }

  async fetch(dashboardId: string): Promise<Dashboard> {
    // refreshing the open dashboard happens in place: the page-level loader
    // would unmount the grid and make every card refetch its chart
    const refresh = this.selectedDashboard?.dashboardId == dashboardId;
    if (!refresh) this.setFetchingDashboard(true);
    try {
      const response = await dashboardService.getDashboard(dashboardId);
      if (!response || !response.dashboardId) {
        throw new Error(`Dashboard ${dashboardId} not found`);
      }
      const detail = new Dashboard().fromJson(response);
      runInAction(() => {
        const current = this.selectedDashboard;
        if (current?.dashboardId == dashboardId) {
          // keep an instance already on screen (its chart doesn't reload)
          // unless the server's copy of that card differs
          const known = new Map(
            current.widgets.map((w: any) => [w.widgetId, w]),
          );
          const same = (a: any, b: any) =>
            JSON.stringify(a.toJson()) === JSON.stringify(b.toJson());
          current.update({
            widgets: detail.widgets.map((w: any) => {
              const kept = known.get(w.widgetId);
              return kept && same(kept, w) ? kept : w;
            }),
          });
        } else {
          this.selectedDashboard = detail;
        }
      });
      return this.selectedDashboard!;
    } finally {
      if (!refresh) this.setFetchingDashboard(false);
    }
  }

  setFetchingDashboard(value: boolean) {
    this.fetchingDashboard = value;
  }

  save(dashboard: Dashboard): Promise<any> {
    this.isSaving = true;
    const isCreating = !dashboard.dashboardId;

    dashboard.metrics = this.selectedWidgets.map((w) => w.metricId);

    return new Promise((resolve, reject) => {
      dashboardService
        .saveDashboard(dashboard)
        .then((_dashboard: any) => {
          runInAction(() => {
            if (isCreating) {
              toast.success('Dashboard created successfully');
              const created = new Dashboard().fromJson(_dashboard);
              created.ownerEmail ||= userStore.account.email;
              created.owner ||= userStore.account.name;
              this.addDashboard(created);
            } else {
              toast.success('Dashboard successfully updated ');
              this.syncDashboardInfo(_dashboard.dashboardId!, _dashboard);
            }
            resolve(_dashboard);
          });
        })
        .catch(() => {
          toast.error('Error saving dashboard');
          reject();
        })
        .finally(() => {
          runInAction(() => {
            this.isSaving = false;
          });
        });
    });
  }

  syncDashboardInfo(
    id: string,
    info: {
      name: string;
      description: string;
      isPublic: boolean;
      createdAt: number;
    },
  ) {
    if (this.selectedDashboard !== null) {
      this.selectedDashboard.updateInfo(info);
    }
    const index = this.dashboards.findIndex((d) => d.dashboardId === id);
    if (index >= 0) {
      this.dashboards[index].updateInfo(info);
    }
  }

  saveMetric(metric: Widget, dashboardId: string): Promise<any> {
    const isCreating = !metric.widgetId;
    return dashboardService.saveMetric(metric, dashboardId).then((metric) => {
      runInAction(() => {
        if (isCreating) {
          this.selectedDashboard?.widgets.push(metric);
        } else {
          this.selectedDashboard?.widgets.map((w) => {
            if (w.widgetId === metric.widgetId) {
              w.update(metric);
            }
          });
        }
      });
    });
  }

  /** Resolves to whether the delete went through (failures are toasted here). */
  deleteDashboard(dashboard: Dashboard): Promise<boolean> {
    this.isDeleting = true;
    return dashboardService
      .deleteDashboard(dashboard.dashboardId)
      .then(() => {
        toast.success('Dashboard deleted successfully');
        runInAction(() => {
          this.removeDashboard(dashboard);
        });
        return true;
      })
      .catch(() => {
        toast.error('Dashboard could not be deleted');
        return false;
      })
      .finally(() => {
        runInAction(() => {
          this.isDeleting = false;
        });
      });
  }

  toJson() {
    return {
      dashboards: this.dashboards.map((d) => d.toJson()),
    };
  }

  fromJson(json: any) {
    runInAction(() => {
      this.dashboards = json.dashboards.map((d: Record<string, any>) =>
        new Dashboard().fromJson(d),
      );
    });
    return this;
  }

  addDashboard(dashboard: Dashboard) {
    this.dashboards.push(new Dashboard().fromJson(dashboard));
  }

  removeDashboard(dashboard: Dashboard) {
    this.dashboards = this.dashboards.filter(
      (d) => d.dashboardId !== dashboard.dashboardId,
    );
  }

  getDashboard(dashboardId: string | number): Dashboard | null {
    return this.dashboards.find((d) => d.dashboardId == dashboardId) || null;
  }

  selectDashboardById = (dashboardId: any) => {
    this.selectedDashboard =
      this.dashboards.find((d) => d.dashboardId == dashboardId) ||
      new Dashboard();
  };

  resetSelectedDashboard = () => {
    this.selectedDashboard = null;
  };

  setSiteId = (siteId: any) => {
    this.siteId = siteId;
  };

  async deleteDashboardWidget(dashboardId: string, widgetId: string) {
    this.isDeleting = true;
    try {
      await dashboardService.deleteWidget(dashboardId, widgetId);
      toast.success('Dashboard updated successfully');
      runInAction(() => {
        this.selectedDashboard?.removeWidget(widgetId);
      });
    } finally {
      this.isDeleting = false;
    }
  }

  /** Resolves false when the cards could not be added (already toasted). */
  async addWidgetToDashboard(
    dashboard: Dashboard,
    metricIds: any,
  ): Promise<boolean> {
    this.isSaving = true;
    try {
      try {
        await dashboardService.addWidget(dashboard, metricIds);
        toast.success('Card added to dashboard.');
        return true;
      } catch {
        toast.error('Card could not be added.');
        return false;
      }
    } finally {
      this.isSaving = false;
    }
  }

  resetPeriod = () => {
    if (this.period) {
      const range = this.period.rangeName;
      if (range !== CUSTOM_RANGE) {
        this.period = Period({ rangeName: this.period.rangeName });
      } else {
        this.period = Period({ rangeName: LAST_24_HOURS });
      }
    }
  };

  setPeriod(period: any) {
    this.period = Period({
      start: period.start,
      end: period.end,
      rangeName: period.rangeName,
    });
  }

  setDrillDownPeriod(period: any) {
    this.drillDownPeriod = Period({
      start: period.start,
      end: period.end,
      rangeName: period.rangeName,
    });
  }

  setComparisonPeriod(period: any, metricId: string) {
    if (!period) {
      return (this.comparisonPeriods[metricId] = null);
    }
    this.comparisonPeriods[metricId] = period;
  }

  toggleAlertModal(val: boolean) {
    this.showAlertModal = val;
  }

  upPendingRequests = () => {
    this.pendingRequests += 1;
  };

  downPendingRequests = () => {
    this.pendingRequests -= 1;
  };

  fetchSampleData = async (
    metric: Widget,
    data: any,
    isSaved: boolean = false,
    period: Record<string, any>,
  ) => {
    return this.fetchMetricChartData(
      metric,
      { ...data, sampleRate: 5 },
      isSaved,
      period,
    );
  };

  fetchMetricChartData(
    metric: Widget,
    data: any,
    isSaved: boolean = false,
    period: Record<string, any>,
    isComparison?: boolean,
    abortSignal?: AbortSignal,
  ): Promise<any> {
    period = period.toTimestamps();
    const params = { ...period, ...data, key: metric.predefinedKey };

    if (!isComparison && metric.page && metric.limit) {
      params.page = metric.page;
      params.limit = metric.limit;
    }

    return new Promise(async (resolve, reject) => {
      this.upPendingRequests();

      if (
        !isComparison &&
        metric.metricType === 'table' &&
        metric.metricOf === 'jsException'
      ) {
        params.limit = 5;
      }

      try {
        const isHeatmap = metric.metricType === HEATMAP && !isComparison;
        // clicks don't depend on the picked session, so they load alongside it;
        // a saved card's params carry no definition, /cards/try needs it
        const points = isHeatmap
          ? metricService
              .getMetricChartData(
                metric,
                { ...metric.toJson(), ...params, metricType: HEATMAP_CLICKS },
                false,
                abortSignal,
              )
              .catch((e) => {
                if (!abortSignal?.aborted) console.error(e);
                return [];
              })
          : null;
        // a dashboard draws the page saved with the card: no session to pick
        const data =
          isHeatmap && isSaved
            ? {}
            : metric.metricType === RETENTION
              ? await productCardsService.getRetention(
                  { ...metric.toJson(), ...params },
                  abortSignal,
                )
              : metric.metricType === FEATURE_USAGE
                ? await productCardsService.getFeatureUsage(
                    { ...metric.toJson(), ...params },
                    abortSignal,
                  )
                : await metricService.getMetricChartData(
                    metric,
                    params,
                    isSaved,
                    abortSignal,
                  );

        if (isHeatmap && data.sessionId) {
          const sessionResp = await sessionStore.fetchSessionInfo(
            data.sessionId,
            abortSignal,
          );
          data.domURL = sessionResp?.domURL || [];
          data.startedAt = sessionResp?.startTs ?? data.startTs ?? 0;
          // the player reads a headerless (pre-v18 tracker) file by this version
          data.trackerVersion = sessionResp?.trackerVersion;
          data.events = [];
        }
        if (points) {
          const loaded = await points;
          // one request answers both: cells for a click map, depths for a scroll map
          const scrollMap = metric.metricOf === HEATMAP_SCROLL_MAP;
          data.points = !scrollMap && Array.isArray(loaded) ? loaded : [];
          data.scroll = scrollMap && isScrollMapData(loaded) ? loaded : null;
        }

        const res = metric.setData(
          data,
          period,
          isComparison,
          data.density ?? params.density,
        );
        resolve(res);
      } catch (error) {
        reject(error);
      } finally {
        setTimeout(() => {
          this.downPendingRequests();
        }, 100);
      }
    });
  }
}
