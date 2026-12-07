// What a tool call is about to fetch, from its arguments, for the loading
// state. Arguments can be partial while the model is still writing them
// (the host closes the JSON early), so nothing here assumes a complete shape.

const TITLES: Record<string, string> = {
  view_recent_sessions: 'Finding sessions',
  view_chart: 'Loading sessions chart',
  view_user_journey: 'Mapping user journeys',
  view_web_vitals: 'Measuring web vitals',
  view_table_chart: 'Ranking',
  view_funnel: 'Building funnel',
  view_logs: 'Searching logs',
  view_session_replay: 'Opening session replay',
};

const METRIC_LABELS: Record<string, string> = {
  LOCATION: 'pages',
  REQUEST: 'network requests',
  referrer: 'referrers',
  userId: 'users',
  userBrowser: 'browsers',
  userOs: 'operating systems',
  userCountry: 'countries',
  userDevice: 'devices',
  screenResolution: 'screen resolutions',
};

const DEFAULT_RANGE: Record<string, string> = {
  view_recent_sessions: 'last 24h',
  view_logs: 'last 24h',
  view_session_replay: '',
};

const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

function describeFilter(filter: any): string {
  const name = text(filter?.name);
  if (!name) return '';
  const condition = (f: any) => {
    const values = Array.isArray(f?.value) ? f.value.map(text).filter(Boolean).join(', ') : '';
    const operator = text(f?.operator) || 'is';
    return values ? `${operator} ${values}` : operator === 'is' ? '' : operator;
  };
  const properties = Array.isArray(filter.properties)
    ? filter.properties.map((p: any) => (text(p?.name) ? `${p.name} ${condition(p)}`.trim() : '')).filter(Boolean)
    : [];
  return properties.length ? `${name}: ${properties.join(', ')}` : `${name} ${condition(filter)}`.trim();
}

function describeLogsInput(a: Record<string, unknown>): string[] {
  const out: string[] = [];
  const list = (v: unknown) => (Array.isArray(v) ? v.map(text).filter(Boolean).join(', ') : '');
  if (text(a.query)) out.push(`"${text(a.query)}"`);
  if (list(a.severities)) out.push(list(a.severities));
  if (list(a.services)) out.push(list(a.services));
  if (Array.isArray(a.attributes)) {
    for (const attr of a.attributes as any[]) {
      const key = text(attr?.key);
      if (key) out.push(`${key} ${text(attr?.op) || 'is'} ${list(attr?.values)}`.trim());
    }
  }
  const valuesOf = a.valuesOf as any;
  if (text(valuesOf?.key)) out.push(`top ${text(valuesOf.key)}`);
  return out;
}

export interface ToolInputSummary {
  title: string;
  details: string[];
}

export function describeToolInput(tool: string | undefined, args: Record<string, unknown> | undefined): ToolInputSummary {
  const a = args ?? {};
  const details: string[] = [];

  let title = (tool && TITLES[tool]) || 'Loading';
  if (tool === 'view_table_chart') {
    const metric = text(a.metricOf);
    title = metric ? `Ranking ${METRIC_LABELS[metric] ?? metric}` : 'Ranking';
  }

  const project = text(a.projectName) || (text(a.siteId) ? `project ${text(a.siteId)}` : '');
  if (project) details.push(project);

  if (tool === 'view_session_replay') {
    if (text(a.sessionId)) details.push(`session ${text(a.sessionId)}`);
    if (text(a.startAt)) details.push(`from ${text(a.startAt)}`);
    return { title, details };
  }

  const start = text(a.startDate);
  const end = text(a.endDate);
  const range = start || end
    ? [start, end || 'now'].filter(Boolean).join(' – ')
    : text(a.period) ? `last ${text(a.period)}`.replace(/^last (today|yesterday)$/, '$1')
    : (tool && tool in DEFAULT_RANGE ? DEFAULT_RANGE[tool] : 'last 7d');
  if (range) details.push(range);

  if (text(a.startPoint)) details.push(`from ${text(a.startPoint)}`);
  if (Array.isArray(a.steps)) {
    const steps = a.steps
      .map((s: any) => (typeof s === 'string' ? s : [text(s?.type), text(s?.value)].filter(Boolean).join(' ')))
      .filter(Boolean);
    if (steps.length) details.push(steps.join(' → '));
  }
  if (tool === 'view_logs') details.push(...describeLogsInput(a));
  if (Array.isArray(a.filters)) {
    for (const filter of a.filters) {
      const label = describeFilter(filter);
      if (label) details.push(label);
    }
  }
  return { title, details };
}
