import { formatDateRange } from '../utils/formatDate';

interface Stats {
  Min: number;
  Avg: number;
  Max: number;
  P50: number;
  P75: number;
  P90: number;
  MinStatus: 'good' | 'medium' | 'bad';
  AvgStatus: 'good' | 'medium' | 'bad';
  MaxStatus: 'good' | 'medium' | 'bad';
  P50Status: 'good' | 'medium' | 'bad';
  P75Status: 'good' | 'medium' | 'bad';
  P90Status: 'good' | 'medium' | 'bad';
}

interface WebVitalsViewProps {
  data: {
    data: any;
    startDate?: string;
    endDate?: string;
  };
}

const metrics = [
  { key: 'domBuildingTime', abbr: 'DOM', name: 'DOM Complete' },
  { key: 'ttfb', abbr: 'TTFB', name: 'Time to First Byte' },
  { key: 'speedIndex', abbr: 'SI', name: 'Speed Index' },
  { key: 'firstContentfulPaintTime', abbr: 'FCP', name: 'First Contentful Paint' },
  { key: 'lcp', abbr: 'LCP', name: 'Largest Contentful Paint' },
  { key: 'cls', abbr: 'CLS', name: 'Cumulative Layout Shift' },
];

const statusToClass: Record<string, string> = {
  good: 'vitals-card--good',
  medium: 'vitals-card--warning',
  bad: 'vitals-card--bad',
};

const statusToVar: Record<string, string> = {
  good: 'var(--or-status-good)',
  medium: 'var(--or-status-warning)',
  bad: 'var(--or-status-bad)',
};

function formatValue(value: number, metricKey: string): string {
  if (!value && value !== 0) return 'N/A';
  if (metricKey === 'cls') {
    return value < 0.01 ? value.toFixed(4) : value.toFixed(3);
  }
  if (value > 1000) return `${(value / 1000).toFixed(2)}s`;
  return `${Math.round(value)}ms`;
}

function WebVitalsView({ data }: WebVitalsViewProps) {
  // API may return { series: { ... } } or flat vitals object
  const rawData = data?.data;
  const vitals = (rawData?.series ? Object.values(rawData.series)[0] : rawData) || {};
  const hasAny = metrics.some(({ key }) => (vitals as any)[key]);

  if (!hasAny) {
    return (
      <div>
        <div className="view-header">
          <span className="view-title">
            Web Vitals
            {formatDateRange(data.startDate, data.endDate) && (
              <span className="view-title-date">{formatDateRange(data.startDate, data.endDate)}</span>
            )}
          </span>
        </div>
        <div className="view-empty">
          <div className="view-empty-title">No data</div>
          <div className="view-empty-text">No page loads were measured for this period and these filters.</div>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="view-header">
        <span className="view-title">
          Web Vitals
          {formatDateRange(data.startDate, data.endDate) && (
            <span className="view-title-date">{formatDateRange(data.startDate, data.endDate)}</span>
          )}
        </span>
      </div>
      <div className="view-subtitle">Showing median (P50) values</div>

      <div className="view-container">
        <div className="vitals-grid">
          {metrics.map(({ key, abbr, name }) => {
            const stats: Stats | undefined = (vitals as any)[key];
            const status = stats?.P50Status ?? '';
            const colorVar = statusToVar[status] || 'var(--or-text-secondary)';
            const cardClass = statusToClass[status] || '';

            return (
              <div key={key} className={`vitals-card ${cardClass}`}>
                <div>
                  <div className="vitals-card-label" style={{ color: colorVar }}>{abbr}</div>
                  <div className="vitals-card-name">{name}</div>
                </div>
                <div className="vitals-card-value" style={{ color: colorVar }}>
                  {stats ? formatValue(stats.P50, key) : 'No data'}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <details className="vitals-detail">
        <summary>Detailed Percentiles</summary>
        <table className="vitals-table">
          <thead>
            <tr>
              <th>Metric</th>
              <th>P50</th>
              <th>P75</th>
              <th>P90</th>
              <th>Avg</th>
            </tr>
          </thead>
          <tbody>
            {metrics.map(({ key, abbr }) => {
              const stats: Stats | undefined = (vitals as any)[key];
              if (!stats) {
                return (
                  <tr key={key}>
                    <td>{abbr}</td>
                    <td colSpan={4}>No data</td>
                  </tr>
                );
              }
              return (
                <tr key={key}>
                  <td>{abbr}</td>
                  <td style={{ color: statusToVar[stats.P50Status] }}>
                    {formatValue(stats.P50, key)}
                  </td>
                  <td style={{ color: statusToVar[stats.P75Status] }}>
                    {formatValue(stats.P75, key)}
                  </td>
                  <td style={{ color: statusToVar[stats.P90Status] }}>
                    {formatValue(stats.P90, key)}
                  </td>
                  <td style={{ color: statusToVar[stats.AvgStatus] }}>
                    {formatValue(stats.Avg, key)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </details>
    </div>
  );
}

export default WebVitalsView;
