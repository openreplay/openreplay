import withPageTitle from '@/components/hocs/withPageTitle';
import { useLocalSort } from '@/lib/use-local-sort';
import { IconButton } from '@/ui/actions/IconButton';
import { Button } from '@/ui/actions/button';
import { type Column, DataTable } from '@/ui/data/table';
import { EmptyState } from '@/ui/feedback/EmptyState';
import { SkeletonRows } from '@/ui/feedback/SkeletonRows';
import { DisplayShell } from '@/ui/filters/DisplayMenu';
import { FilterStrip } from '@/ui/filters/FilterStrip';
import { SearchField } from '@/ui/inputs/SearchField';
import { Switch } from '@/ui/inputs/switch';
import { ListFooter } from '@/ui/layout/ListFooter';
import { PageCard } from '@/ui/layout/PageCard';
import { setRowsPerPage, useRowsPerPage } from '@/ui/layout/rows-per-page';
import { Tooltip } from '@/ui/overlays/tooltip';
import { useQuery } from '@tanstack/react-query';
import withPermissions from 'HOCs/withPermissions';
import { Activity, BookOpen, Layers, UserRound } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import React from 'react';
import { useTranslation } from 'react-i18next';

import { useStore } from 'App/mstore';
import { useHistory, useLocation } from 'App/routing';

import '../data-management.css';
import { DM_DOCS, HiddenMark, compact } from '../shared';
import PropertyPage from './PropertyPage';
import { type DistinctProperty, fetchList } from './api';

type Kind = 'users' | 'events';
type View = 'all' | Kind;
type Row = DistinctProperty & { kind: Kind };

const KIND_ICON: Record<Kind, React.ReactNode> = {
  users: <UserRound size={13} />,
  events: <Activity size={13} />,
};

const asKind = (v: string | null): Kind | null =>
  v === 'users' || v === 'events' ? v : null;

const SHOW_HIDDEN_KEY = 'data-management-properties-show-hidden';
const readShowHidden = () => {
  try {
    return localStorage.getItem(SHOW_HIDDEN_KEY) !== 'false';
  } catch {
    return true;
  }
};

const volumeOf = (p: Row) => (p.kind === 'users' ? p.usersCount : p.count) ?? 0;

const SORTERS = {
  name: (a: Row, b: Row) => a.name.localeCompare(b.name),
  displayName: (a: Row, b: Row) => a.displayName.localeCompare(b.displayName),
  count: (a: Row, b: Row) => volumeOf(a) - volumeOf(b),
};

const tagged = (kind: Kind, data?: { properties: DistinctProperty[] }): Row[] =>
  (data?.properties ?? []).map((p) => ({ ...p, kind }));

function ListPage() {
  const { t } = useTranslation();
  const history = useHistory();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const view: View = asKind(params.get('view')) ?? 'all';
  const picked = params.get('property');
  const pickedKind =
    asKind(params.get('kind')) ?? (view === 'all' ? null : view);
  const { projectsStore } = useStore();
  const siteId = projectsStore.activeSiteId;
  const [query, setQuery] = React.useState('');
  const [page, setPage] = React.useState(1);
  const pageSize = useRowsPerPage('properties');
  const [showHidden, setShowHidden] = React.useState(readShowHidden);
  const toggleHidden = (v: boolean) => {
    setShowHidden(v);
    setPage(1);
    try {
      localStorage.setItem(SHOW_HIDDEN_KEY, String(v));
    } catch {}
  };
  const users = useQuery({
    queryKey: ['props-list', siteId, 'users'],
    queryFn: () => fetchList('users'),
  });
  const events = useQuery({
    queryKey: ['props-list', siteId, 'events'],
    queryFn: () => fetchList('events'),
  });
  const sourcesFor = (kind: Kind | null) =>
    kind === 'users' ? [users] : kind === 'events' ? [events] : [users, events];
  const listSources = sourcesFor(view === 'all' ? null : view);
  const isPending = listSources.some((q) => q.isPending);
  const failed = listSources.filter((q) => q.isLoadingError);
  const all = React.useMemo(
    () => [...tagged('users', users.data), ...tagged('events', events.data)],
    [users.data, events.data],
  );

  const q = query.trim().toLowerCase();
  const matched = React.useMemo(
    () =>
      all
        .filter((p) => showHidden || p.status === 'visible')
        .filter(
          (p) =>
            !q ||
            p.name.toLowerCase().includes(q) ||
            p.displayName.toLowerCase().includes(q) ||
            p.description.toLowerCase().includes(q),
        )
        .sort((a, b) => b.createdAt - a.createdAt),
    [all, showHidden, q],
  );
  const visible =
    view === 'all' ? matched : matched.filter((p) => p.kind === view);
  const countOf = (kind: Kind) => matched.filter((p) => p.kind === kind).length;
  const { sort, onSort, sorted } = useLocalSort(visible, SORTERS);
  const rows = sorted.slice((page - 1) * pageSize, page * pageSize);

  const go = (next: Record<string, string | null>) => {
    const p = new URLSearchParams(location.search);
    Object.entries(next).forEach(([k, v]) =>
      v == null ? p.delete(k) : p.set(k, v),
    );
    history.push({ search: p.toString() });
  };

  if (picked) {
    const back = () => go({ property: null, kind: null });
    const prop = all.find(
      (p) => p.name === picked && (!pickedKind || p.kind === pickedKind),
    );
    const backLabel = t('Properties');
    const propPending = sourcesFor(pickedKind).some((q) => q.isPending);
    if (propPending || !prop)
      return (
        <PageCard back={{ label: backLabel, onClick: back }} title={picked}>
          {propPending ? (
            <SkeletonRows rows={4} columns={[30, 70]} />
          ) : (
            <EmptyState
              art="properties"
              title={t('Property {{name}} not found', { name: picked })}
              action={<Button onClick={back}>{t('Back to properties')}</Button>}
            />
          )}
        </PageCard>
      );
    return (
      <PropertyPage
        source={prop.kind}
        property={prop}
        back={{ label: backLabel, onClick: back }}
        refetchList={() =>
          void (prop.kind === 'users' ? users : events).refetch()
        }
      />
    );
  }

  const columns: Column<Row>[] = [
    {
      title: view === 'events' ? t('Name') : t('Property'),
      key: 'name',
      width: '24%',
      sortable: true,
      render: (p) => (
        <span className="m-dmg__identity-cell">
          {view === 'all' && (
            <Tooltip
              title={
                p.kind === 'users' ? t('User property') : t('Event property')
              }
              delay={300}
            >
              <span className="inline-flex text-content-decorative">
                {KIND_ICON[p.kind]}
              </span>
            </Tooltip>
          )}
          <span className="m-truncate m-dmg__mono">{p.name}</span>
          {p.status === 'hidden' && <HiddenMark />}
        </span>
      ),
    },
    {
      title: t('Display name'),
      key: 'displayName',
      width: '20%',
      sortable: true,
      render: (p) => <span className="m-truncate block">{p.displayName}</span>,
    },
    {
      title: t('Description'),
      key: 'description',
      width: '40%',
      render: (p) =>
        p.description ? (
          <Tooltip title={p.description} delay={400}>
            <span className="m-truncate block text-content-secondary">
              {p.description}
            </span>
          </Tooltip>
        ) : (
          <span className="text-content-disabled">—</span>
        ),
    },
    {
      title:
        view === 'all'
          ? t('Volume')
          : view === 'users'
            ? t('# Users')
            : t('30-day volume'),
      key: 'count',
      width: '16%',
      align: 'right',
      sortable: true,
      render: (p) => (
        <span className="m-dmg__mono">{compact.format(volumeOf(p))}</span>
      ),
    },
  ];

  return (
    <PageCard
      title={t('Properties')}
      subtitle={t('Attributes captured on users and events.')}
      actions={
        <>
          <SearchField
            placeholder={
              view === 'all'
                ? t('Search properties')
                : view === 'users'
                  ? t('Search user properties')
                  : t('Search event properties')
            }
            value={query}
            onChange={(v) => {
              setQuery(v);
              setPage(1);
            }}
          />
        </>
      }
      toolbar={
        <>
          <FilterStrip
            label={t('Which properties')}
            items={[
              {
                key: 'all',
                label: t('All'),
                icon: <Layers size={13} />,
                count: matched.length,
              },
              {
                key: 'users',
                label: t('User'),
                icon: KIND_ICON.users,
                count: countOf('users'),
              },
              {
                key: 'events',
                label: t('Event'),
                icon: KIND_ICON.events,
                count: countOf('events'),
              },
            ]}
            selected={[view]}
            onSelect={(v) => {
              setPage(1);
              go({ view: v === 'all' ? null : v, property: null, kind: null });
            }}
          />
          <div className="m-page__controls">
            <DisplayShell
              changeCount={showHidden ? 0 : 1}
              onReset={() => toggleHidden(true)}
              rows={[
                {
                  id: 'hidden',
                  label: t('Show hidden properties'),
                  control: (
                    <Switch
                      checked={showHidden}
                      onCheckedChange={toggleHidden}
                      aria-label={t('Show hidden properties')}
                    />
                  ),
                },
              ]}
            />
            <IconButton
              icon={<BookOpen size={14} />}
              label={t('Documentation')}
              variant="ghost"
              onClick={() => window.open(DM_DOCS, '_blank')}
            />
          </div>
        </>
      }
    >
      {isPending ? (
        <SkeletonRows rows={5} columns={[24, 20, 40, 16]} />
      ) : failed.length > 0 ? (
        <EmptyState
          title={t('Could not load properties')}
          hint={t('Check your connection and try again.')}
          action={
            <Button
              loading={failed.some((q) => q.isFetching)}
              onClick={() => failed.forEach((q) => void q.refetch())}
            >
              {t('Try again')}
            </Button>
          }
        />
      ) : !all.some((p) => view === 'all' || p.kind === view) ? (
        <EmptyState
          art="properties"
          title={t('No properties yet')}
          hint={
            view === 'events'
              ? t(
                  'What an event carries with it: the page, the element, the value. The first events bring the first keys.',
                )
              : t(
                  'What your code attaches to a person: plan, company, role, one key at a time. Send one and it is catalogued here.',
                )
          }
        />
      ) : visible.length === 0 ? (
        <EmptyState
          art="search"
          state="properties-nomatch"
          title={t('No properties match')}
          hint={t('Clear the search, or show the hidden ones too.')}
          action={
            <Button
              onClick={() => {
                setQuery('');
                toggleHidden(true);
              }}
            >
              {t('Show all properties')}
            </Button>
          }
        />
      ) : (
        <>
          <DataTable<Row>
            rowKey={(p) => `${p.kind}:${p.name}`}
            columns={columns}
            rows={rows}
            sort={sort}
            onSort={onSort}
            onRowClick={(p) => go({ property: p.name, kind: p.kind })}
            ariaLabel={t('Properties')}
          />
          <ListFooter
            fit="properties"
            page={page}
            pageSize={pageSize}
            total={visible.length}
            noun={(count, n) => t('{{n}} properties', { count, n })}
            onPage={setPage}
            onPageSize={(n) => {
              setRowsPerPage(n);
              setPage(1);
            }}
          />
        </>
      )}
    </PageCard>
  );
}

export default withPageTitle('Properties')(
  withPermissions(['DATA_MANAGEMENT'], '', false, false)(observer(ListPage)),
);
