import { Button } from '@/ui/actions/button';
import { AiAccessDialog } from '@/ui/ai/AiAccessDialog';
import { AiLockedRow } from '@/ui/ai/AiLockedRow';
import { DateRange } from '@/ui/inputs/DateRange';
import { MultiSelect } from '@/ui/inputs/multi-select';
import { Switch } from '@/ui/inputs/switch';
import { Segmented } from '@/ui/inputs/toggle-group';
import {
  DrawerCount,
  DrawerFooter,
  EntityDrawer,
  Section,
} from '@/ui/overlays/EntityDrawer';
import { useToast } from '@/ui/overlays/toast';
import { Tooltip } from '@/ui/overlays/tooltip';
import { useQuery } from '@tanstack/react-query';
import Period, {
  LAST_7_DAYS,
  LAST_24_HOURS,
  LAST_30_DAYS,
} from 'Types/app/period';
import { DateTime } from 'luxon';
import { observer } from 'mobx-react-lite';
import React from 'react';
import { useTranslation } from 'react-i18next';

import { mapSegments } from 'App/components/DataManagement/Segments/api';
import { CUSTOM_RANGE } from 'App/dateRange';
import { useStore } from 'App/mstore';
import FilterModel from 'App/mstore/types/filter';
import { userService } from 'App/services';

import {
  FilterBar,
  buildFilterEditor,
  isNullary,
  seriesTarget,
  useCatalogue,
} from 'Shared/FilterEditor';

import { SectionIcon } from './SectionIcon';
import { hasArmadaAccess } from './access';
import {
  ALL_CHAPTERS,
  AUDIT_PERIODS,
  type AuditDraft,
  type AuditScope,
  CHAPTERS,
  type ChapterKey,
  DEFAULT_PERIOD,
  MAX_CUSTOM_DAYS,
  MAX_RECIPIENTS,
  MAX_SEGMENTS,
  canEstimate,
  clampCustomRange,
  draftProblem,
  eligibleTeammates,
  orderChapters,
  periodName,
  rangeLabel,
  toCreateRequest,
  usableChapters,
} from './model';
import './new-audit-drawer.css';
import { useAuditEstimate, useCreateAudit } from './queries';
import type { AuditFilter, PeriodDays } from './types';

const RANGE_OF: Record<number, string> = {
  1: LAST_24_HOURS,
  7: LAST_7_DAYS,
  30: LAST_30_DAYS,
};
const DAYS_OF: Record<string, PeriodDays> = {
  [LAST_24_HOURS]: 1,
  [LAST_7_DAYS]: 7,
  [LAST_30_DAYS]: 30,
};

const hasValue = (f: { operator?: string; value?: unknown[] }) =>
  isNullary(f.operator ?? '') ||
  (f.value ?? []).some((v) => v !== '' && v != null);

interface Props {
  open: boolean;
  onClose: () => void;
  /** after the audit is created (the drawer closes itself) */
  onCreated?: () => void;
}

function NewAuditDrawer({ open, onClose, onCreated }: Props) {
  const { t } = useTranslation();
  const toast = useToast();
  const { projectsStore, searchStore, userStore } = useStore();
  const siteId = projectsStore.activeSiteId;
  const me = Number(userStore.account?.id);
  const armada = hasArmadaAccess();

  const [name, setName] = React.useState('');
  const [scope, setScope] = React.useState<AuditScope>('full');
  const [segmentIds, setSegmentIds] = React.useState<string[]>([]);
  const [period, setPeriod] = React.useState(() =>
    Period({ rangeName: RANGE_OF[DEFAULT_PERIOD] }),
  );
  const [chapters, setChapters] = React.useState<ChapterKey[]>(() => [
    ...ALL_CHAPTERS,
  ]);
  const [notify, setNotify] = React.useState(true);
  const [alsoTo, setAlsoTo] = React.useState<string[]>([]);
  const [aiInfo, setAiInfo] = React.useState(false);
  const [filter] = React.useState(() => new FilterModel());
  const [, bump] = React.useReducer((n: number) => n + 1, 0);
  const editor = buildFilterEditor(seriesTarget(filter, bump));
  const catalogue = useCatalogue(['sessions']);
  const entries = React.useMemo(
    () => catalogue.filter((e) => !e.isEvent),
    [catalogue],
  );

  const { data: segments = [] } = useQuery({
    queryKey: ['segments-list', siteId],
    queryFn: async () => {
      await searchStore.ensureSavedSearchList(true);
      return mapSegments(searchStore.savedSearchRaw);
    },
    enabled: open && !!siteId,
  });
  const segmentOptions = React.useMemo(() => {
    const mine = segments.filter((s) => s.userId === me);
    const team = segments.filter((s) => s.userId !== me);
    return [...mine, ...team].map((s) => ({ value: s.id, label: s.name }));
  }, [segments, me]);

  // the team and roles lists are admin-only, so only admins pick teammates
  const canPickTeam = !!userStore.isAdmin;
  // self-hosted EE sends `edition: 'ee'` and no plan type
  const enterprise = userStore.isEnterprise;
  const { data: teammates = [] } = useQuery({
    queryKey: ['audit-teammates', siteId, me, enterprise],
    queryFn: async () => {
      const [members, roles] = await Promise.all([
        userService.all(),
        userService.getRoles(),
      ]);
      return eligibleTeammates(members, roles, {
        me,
        projectId: siteId!,
        enterprise,
      });
    },
    enabled: open && notify && canPickTeam && !!siteId && me > 0,
    staleTime: 60_000,
  });
  const teammateOptions = React.useMemo(
    () =>
      teammates.map((m) => ({
        value: String(m.id),
        label: m.name,
        hint: m.name === m.email ? undefined : m.email,
        keywords: m.email,
      })),
    [teammates],
  );
  // a teammate the list no longer offers drops out of the picks
  const picked = alsoTo.filter((id) =>
    teammateOptions.some((o) => o.value === id),
  );
  const pickTeammates = (next: string[]) =>
    setAlsoTo(next.length > MAX_RECIPIENTS - 1 ? picked : next);

  // the days picked on the calendar (app timezone), as the API's UTC days
  const daysOf = (p: typeof period) =>
    clampCustomRange(
      {
        from: DateTime.fromMillis(p.start).toISODate() ?? '',
        to: DateTime.fromMillis(p.end || p.start).toISODate() ?? '',
      },
      new Date().toISOString().slice(0, 10),
    );
  const [clamped, setClamped] = React.useState(false);
  // a range past today or over 30 days snaps to what the API reads
  const pickPeriod = (p: typeof period) => {
    if (p.rangeName !== CUSTOM_RANGE || !p.start) {
      setClamped(false);
      setPeriod(p);
      return;
    }
    const c = daysOf(p);
    setClamped(c.clamped);
    setPeriod(
      c.clamped
        ? Period({
            rangeName: CUSTOM_RANGE,
            start: DateTime.fromISO(c.from).startOf('day').toMillis(),
            end: DateTime.fromISO(c.to).endOf('day').toMillis(),
          })
        : p,
    );
  };
  const custom =
    period.rangeName === CUSTOM_RANGE && period.start
      ? daysOf(period)
      : undefined;
  const rules = filter.filters.filter((f) => !f.isEvent);
  const unfinished =
    scope === 'full' ? rules.filter((f) => !hasValue(f)).length : 0;
  const draft: AuditDraft = {
    name,
    scope,
    segmentIds,
    filters: rules
      .filter((f) => hasValue(f))
      .map((f) => f.toJson() as AuditFilter),
    periodDays: DAYS_OF[period.rangeName] ?? DEFAULT_PERIOD,
    custom: custom ? { from: custom.from, to: custom.to } : undefined,
    chapters,
    notify,
    alsoNotify: picked.map(Number),
    creatorId: me || undefined,
  };
  // the count doesn't depend on the name, the email or the chapters; without chapters the
  // API also says whether this project may use AI sections
  const estimate = useAuditEstimate(
    open && canEstimate(draft)
      ? {
          ...toCreateRequest(draft, armada),
          name: undefined,
          notify: undefined,
          notifyUserIds: undefined,
          sections: undefined,
        }
      : null,
  );
  const hasAi = estimate.data?.aiAvailable ?? armada;
  const request = toCreateRequest(draft, hasAi);
  const counting = canEstimate(draft) && !estimate.settled;
  const matched = counting ? undefined : estimate.data?.matchedSessions;
  const create = useCreateAudit();

  const problem = draftProblem(draft, hasAi, unfinished);
  const why =
    problem === 'name'
      ? t('Give it a name first')
      : problem === 'segment'
        ? t('Pick at least one segment')
        : problem === 'unfinishedFilters'
          ? t('{{n}} filters need a value', {
              n: unfinished,
              count: unfinished,
            })
          : problem === 'sections'
            ? t('Pick at least one section')
            : counting
              ? t('Counting sessions…')
              : matched === 0
                ? t('No sessions match this scope in the period')
                : undefined;

  // a pick past the cap is refused
  const pickSegments = (next: string[]) =>
    setSegmentIds(next.length > MAX_SEGMENTS ? segmentIds : next);

  const generate = () =>
    create.mutate(request, {
      onSuccess: () => {
        toast.success(t('Audit started, ready in a few minutes'));
        onCreated?.();
        onClose();
      },
      onError: (e) => toast.error(e.message),
    });

  const job = !canEstimate(draft) ? (
    <span className="m-nad__job-note">{t('Pick at least one segment')}</span>
  ) : counting ? (
    <span className="m-nad__job-note">{t('Counting sessions…')}</span>
  ) : matched == null ? (
    <span className="m-nad__job-note">
      {t('The session count isn’t available right now')}
    </span>
  ) : (
    <DrawerCount n={matched} />
  );

  const usable = usableChapters(hasAi);
  const allUsable = usable.length;
  // self-hosted EE can't get Armada from support, so AI-only chapters are left out, not locked
  const selfHosted = userStore.account?.edition === 'ee';
  const shownChapters = selfHosted
    ? CHAPTERS.filter((c) => usable.includes(c.key))
    : CHAPTERS;

  return (
    <EntityDrawer
      size="wide"
      open={open}
      onClose={onClose}
      title={name}
      onTitleChange={setName}
      autoEditTitle
      namePlaceholder={t('Name this audit')}
      eyebrow={t('Audit · New')}
      footer={
        <DrawerFooter
          left={
            <div className="m-nad__job" aria-live="polite">
              {job}
            </div>
          }
          right={
            <>
              <Button onClick={onClose}>{t('Cancel')}</Button>
              <Tooltip title={why}>
                <span>
                  <Button
                    variant="primary"
                    disabled={why != null || create.isPending}
                    loading={create.isPending}
                    onClick={generate}
                  >
                    {t('Generate audit')}
                  </Button>
                </span>
              </Tooltip>
            </>
          }
        />
      }
    >
      <Section
        title={t('Sessions')}
        hint={t(
          'What the report counts: the full traffic, or up to 3 segments.',
        )}
      >
        <div className="m-nad__stack">
          <Segmented<AuditScope>
            value={scope}
            onChange={setScope}
            ariaLabel={t('Which sessions')}
            options={[
              { value: 'full', label: t('Full traffic') },
              { value: 'segments', label: t('Segments') },
            ]}
          />
          {scope === 'full' ? (
            <div className="m-nad__filters">
              <p className="m-nad__label">{t('Only sessions that match')}</p>
              <FilterBar
                variant="panel"
                emptyAs="button"
                editor={editor}
                entries={entries}
                lead={t('Add filter')}
                ariaLabel={t('Session filters')}
              />
            </div>
          ) : (
            <div className="m-nad__filters">
              <p className="m-nad__label">
                {t(
                  'Up to {{n}}, each read side by side with the full traffic',
                  {
                    n: MAX_SEGMENTS,
                  },
                )}
              </p>
              <MultiSelect<string>
                className="m-nad__segment"
                value={segmentIds}
                onChange={pickSegments}
                placeholder={t('Pick segments')}
                ariaLabel={t('Segments')}
                searchable={{
                  placeholder: t('Search segments'),
                  empty: t('No segments yet'),
                }}
                options={segmentOptions}
              />
            </div>
          )}
        </div>
      </Section>

      <Section
        title={t('Period')}
        hint={t(
          'Up to {{n}} days, compared with the same length of time just before.',
          { n: MAX_CUSTOM_DAYS },
        )}
      >
        <div className="m-nad__period">
          <DateRange
            field={t('Period')}
            period={period}
            onChange={pickPeriod}
            resting={RANGE_OF[DEFAULT_PERIOD]}
            options={[
              ...AUDIT_PERIODS.map((d) => ({
                value: RANGE_OF[d],
                label: periodName(d),
              })),
              { value: CUSTOM_RANGE, label: t('Custom range') },
            ]}
          />
          {custom && (
            <p className="m-nad__label">
              {clamped
                ? t(
                    'Reads {{range}}, {{n}} days: a custom range ends today at the latest and covers at most {{max}} days.',
                    {
                      range: rangeLabel(
                        Date.parse(custom.from),
                        Date.parse(custom.to),
                      ),
                      n: custom.days,
                      max: MAX_CUSTOM_DAYS,
                    },
                  )
                : t('Reads {{range}}, {{n}} days.', {
                    range: rangeLabel(
                      Date.parse(custom.from),
                      Date.parse(custom.to),
                    ),
                    n: custom.days,
                  })}
            </p>
          )}
        </div>
      </Section>

      <Section
        title={t('Sections')}
        hint={t('What the report covers. Each one is a chapter of its slides.')}
      >
        <MultiSelect<ChapterKey>
          className="m-nad__sections-pick"
          value={chapters}
          onChange={(next) => setChapters(orderChapters(next, hasAi))}
          placeholder={t('Pick sections')}
          ariaLabel={t('Report sections')}
          allLabel={t('All {{n}} sections', { n: allUsable })}
          options={shownChapters.map((c) => {
            const label = (
              <span className="m-nad__sec">
                <span className="m-nad__sec-name">{t(c.name)}</span>
                <span className="m-nad__sec-brief">{t(c.brief)}</span>
              </span>
            );
            return {
              value: c.key,
              label,
              text: t(c.name),
              icon: <SectionIcon section={c.key} />,
              locked: usable.includes(c.key) ? undefined : (
                <AiLockedRow
                  compact
                  icon={<SectionIcon section={c.key} />}
                  onUnlock={() => setAiInfo(true)}
                >
                  {label}
                </AiLockedRow>
              ),
            };
          })}
        />
      </Section>

      <Section
        title={t('When it is ready')}
        hint={t(
          "It takes a few minutes. The report opens from the audit's row.",
        )}
      >
        <label className="m-nad__row">
          <Switch checked={notify} onCheckedChange={setNotify} />
          <span>{t('Email me when it is ready')}</span>
        </label>
        {notify && teammateOptions.length > 0 && (
          <div className="m-nad__also">
            <p className="m-nad__label">
              {picked.length >= MAX_RECIPIENTS - 1
                ? t('Also send to, up to {{n}} teammates', {
                    n: MAX_RECIPIENTS - 1,
                  })
                : t('Also send to')}
            </p>
            <MultiSelect<string>
              className="m-nad__also-pick"
              value={picked}
              onChange={pickTeammates}
              placeholder={t('Teammates')}
              ariaLabel={t('Also send to')}
              searchable={{
                placeholder: t('Search teammates'),
                empty: t('No teammates match'),
              }}
              options={teammateOptions}
            />
          </div>
        )}
      </Section>
      <AiAccessDialog open={aiInfo} onClose={() => setAiInfo(false)} />
    </EntityDrawer>
  );
}

export default observer(NewAuditDrawer);
