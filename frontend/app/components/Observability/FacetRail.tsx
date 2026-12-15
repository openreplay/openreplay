import { IconButton } from '@/ui/actions/IconButton';
import { CheckRow } from '@/ui/inputs/CheckRow';
import { SearchField } from '@/ui/inputs/SearchField';
import { PopoverSearch } from '@/ui/overlays/PopoverSearch';
import { PopoverPanel } from '@/ui/overlays/popover';
import { Tooltip } from '@/ui/overlays/tooltip';
import {
  ChevronDown,
  ListFilter,
  ListPlus,
  PanelLeftClose,
  Search,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { compactCount } from './logs-logic';

export interface FacetValue {
  value: string;
  label: string;
  count: number;
  /** ticked: every box is, until the facet's rules leave it out */
  on: boolean;
}

export interface FacetRailProps {
  facets: readonly {
    key: string;
    label: string;
    values: readonly FacetValue[];
    loading?: boolean;
    failed?: boolean;
    /** a value's own colour mark (Status: OK, Unset, Error) */
    marks?: Readonly<Record<string, string>>;
  }[];
  /** tick or untick a box; `listed` is every value the facet shows */
  onToggle: (key: string, value: string, listed: readonly string[]) => void;
  /** this value and no other */
  onOnly: (key: string, value: string) => void;
  /** every box ticked again: no filter */
  onSelectAll: (key: string) => void;
  /** Drilldown on this one attribute */
  onDrill?: (key: string) => void;
  drillKey?: string | null;
  onHide: () => void;
  facetKeys: readonly string[];
  onFacetKeys: (keys: string[]) => void;
  choices: readonly { key: string; label: string }[];
}

const SHOWN = 6;

export function FacetRail({
  facets,
  onToggle,
  onOnly,
  onSelectAll,
  onDrill,
  drillKey,
  onHide,
  facetKeys,
  onFacetKeys,
  choices,
}: FacetRailProps) {
  const { t } = useTranslation();
  return (
    <aside className="m-logs__rail" aria-label={t('Facets')}>
      <div className="m-logs__rail-head">
        <span>{t('Facets')}</span>
        <FacetPicker
          facetKeys={facetKeys}
          onFacetKeys={onFacetKeys}
          choices={choices}
        />
        <span className="m-logs__rail-hide">
          <IconButton
            icon={<PanelLeftClose size={14} />}
            label={t('Hide the facets')}
            variant="ghost"
            size="xs"
            onClick={onHide}
          />
        </span>
      </div>
      {facets.map((f) => (
        <Facet
          key={f.key}
          facetKey={f.key}
          label={f.label}
          values={f.values}
          loading={f.loading}
          failed={f.failed}
          marks={f.marks}
          drilled={drillKey === f.key}
          onToggle={onToggle}
          onOnly={onOnly}
          onSelectAll={onSelectAll}
          onDrill={onDrill}
        />
      ))}
    </aside>
  );
}

function FacetPicker({
  facetKeys,
  onFacetKeys,
  choices,
}: {
  facetKeys: readonly string[];
  onFacetKeys: (keys: string[]) => void;
  choices: readonly { key: string; label: string }[];
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const lower = q.trim().toLowerCase();
  const shown = choices.filter(
    (c) =>
      !lower ||
      c.label.toLowerCase().includes(lower) ||
      c.key.toLowerCase().includes(lower),
  );
  const content = (
    <div className="m-logs__facet-picker">
      <PopoverSearch placeholder={t('Search keys')} value={q} onChange={setQ} />
      <div
        className="m-logs__facet-picker-list"
        role="menu"
        aria-label={t('Facets')}
      >
        {shown.map((c) => {
          const on = facetKeys.includes(c.key);
          return (
            <CheckRow
              key={c.key}
              on={on}
              onToggle={() =>
                onFacetKeys(
                  on
                    ? facetKeys.filter((k) => k !== c.key)
                    : [...facetKeys, c.key],
                )
              }
            >
              {c.label}
            </CheckRow>
          );
        })}
        {shown.length === 0 && (
          <span className="m-logs__more">{t('No key matches')}</span>
        )}
      </div>
    </div>
  );
  return (
    <span className="m-logs__rail-pick">
      <PopoverPanel
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) setQ('');
        }}
        placement="bottomLeft"
        content={content}
      >
        <IconButton
          icon={<ListPlus size={14} />}
          label={t('Choose facets')}
          variant="ghost"
          size="xs"
          open={open}
        />
      </PopoverPanel>
    </span>
  );
}

function Facet({
  facetKey,
  label,
  values,
  loading,
  failed,
  marks,
  drilled,
  onToggle,
  onOnly,
  onSelectAll,
  onDrill,
}: {
  facetKey: string;
  label: string;
  values: readonly FacetValue[];
  loading?: boolean;
  failed?: boolean;
  marks?: Readonly<Record<string, string>>;
  drilled?: boolean;
  onToggle: (key: string, value: string, listed: readonly string[]) => void;
  onOnly: (key: string, value: string) => void;
  onSelectAll: (key: string) => void;
  onDrill?: (key: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const [q, setQ] = useState('');
  const [searching, setSearching] = useState(false);
  const fieldRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (searching) fieldRef.current?.querySelector('input')?.focus();
  }, [searching]);
  const toggleSearch = () => {
    if (searching) setQ('');
    setSearching((s) => !s);
  };
  const ticked = values.filter((v) => v.on).length;
  const untouched = ticked === values.length;
  const listed = values.map((v) => v.value);
  const order = marks ? Object.keys(marks) : null;
  const sorted = order
    ? [...values].sort(
        (x, y) =>
          (order.indexOf(x.value) + 1 || 99) -
          (order.indexOf(y.value) + 1 || 99),
      )
    : values;
  const searchable = values.length > 8;
  const term = searchable && searching ? q : '';
  const lower = term.toLowerCase();
  const shown = (
    term ? sorted.filter((v) => v.label.toLowerCase().includes(lower)) : sorted
  ).slice(0, all || term ? undefined : SHOWN);
  const hidden = values.length - SHOWN;
  return (
    <section className={`m-logs__facet${open ? '' : ' is-closed'}`}>
      <div className="m-logs__facet-row">
        <button
          type="button"
          className="m-logs__facet-head"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <ChevronDown size={13} />
          <span className="m-truncate" title={label}>
            {label}
          </span>
        </button>
        {searchable && open && (
          <IconButton
            icon={<Search size={13} />}
            label={t('Search {{label}}', { label: label.toLowerCase() })}
            variant="ghost"
            size="xs"
            pressed={searching}
            onClick={toggleSearch}
          />
        )}
        {onDrill && untouched && open && (
          <IconButton
            icon={<ListFilter size={13} />}
            label={t('Drill into {{label}}', { label })}
            variant="ghost"
            size="xs"
            pressed={drilled}
            onClick={() => onDrill(facetKey)}
          />
        )}
        {!untouched && (
          <button
            type="button"
            className="m-logs__facet-all"
            onClick={() => onSelectAll(facetKey)}
            aria-label={t('Select all {{label}} values', {
              label: label.toLowerCase(),
            })}
          >
            {t('Select all')}
          </button>
        )}
      </div>
      {open && (
        <div
          className={`m-logs__facet-body${untouched ? ' is-all' : ''}`}
          role="group"
          aria-label={label}
        >
          {searchable && searching && (
            <div
              ref={fieldRef}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  toggleSearch();
                }
              }}
            >
              <SearchField
                size="sm"
                placeholder={t('Search {{label}}', {
                  label: label.toLowerCase(),
                })}
                value={q}
                onChange={setQ}
              />
            </div>
          )}
          {shown.map((v) => {
            // unticking the one box left selects all instead of emptying the list
            const last = v.on && ticked === 1 && values.length > 1;
            const mark = marks?.[v.value];
            const row = (
              <CheckRow
                boxed
                on={v.on}
                onToggle={() => onToggle(facetKey, v.value, listed)}
                icon={
                  mark ? (
                    <span
                      className="m-logs__facet-mark"
                      style={{ background: mark }}
                    />
                  ) : undefined
                }
                meta={
                  <span className={v.count === 0 ? 'is-zero' : undefined}>
                    {compactCount(v.count)}
                  </span>
                }
              >
                {v.label}
              </CheckRow>
            );
            return (
              <div key={v.value} className="m-logs__facet-val">
                {last ? (
                  <Tooltip
                    title={t('Unchecking this selects all')}
                    side="right"
                  >
                    <span className="m-logs__facet-tip">{row}</span>
                  </Tooltip>
                ) : (
                  row
                )}
                {values.length > 1 && !last && (
                  <button
                    type="button"
                    className="m-logs__facet-only"
                    onClick={() => onOnly(facetKey, v.value)}
                    aria-label={t('Only {{value}}', { value: v.label })}
                  >
                    {t('Only')}
                  </button>
                )}
              </div>
            );
          })}
          {shown.length === 0 && (
            <span className="m-logs__more">
              {loading
                ? t('Loading…')
                : term
                  ? t('Nothing matches “{{q}}”', { q: term })
                  : failed
                    ? t("The values didn't load")
                    : t('No values in this window')}
            </span>
          )}
          {!term && hidden > 0 && (
            <button
              type="button"
              className="m-logs__more"
              onClick={() => setAll((a) => !a)}
            >
              {all ? t('Fewer') : t('{{n}} more', { n: hidden })}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
