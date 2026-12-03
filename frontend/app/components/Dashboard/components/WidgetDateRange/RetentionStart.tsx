import { MenuButton } from '@/ui/actions/menu-button';
import { Calendar } from '@/ui/inputs/calendar';
import '@/ui/inputs/date-range.css';
import { PopoverPanel } from '@/ui/overlays/popover';
import { CalendarDays, ChevronDown } from 'lucide-react';
import { DateTime } from 'luxon';
import { observer } from 'mobx-react-lite';
import React from 'react';
import { useTranslation } from 'react-i18next';

import { useStore } from 'App/mstore';
import { RETENTION_DAYS, type RetentionDays } from 'App/mstore/types/retention';

// the calendar draws browser-local days, the card counts days in the app's
// timezone: map by calendar day, not by instant
const toGridDay = (ms: number) => {
  const d = DateTime.fromMillis(ms);
  return new Date(d.year, d.month - 1, d.day);
};
const fromGridDay = (day: Date) =>
  DateTime.fromObject({
    year: day.getFullYear(),
    month: day.getMonth() + 1,
    day: day.getDate(),
  }).toMillis();

/** A retention card's time: the day its users were first seen, and how long
    they are followed, where other cards have their window. */
function RetentionStart() {
  const { t } = useTranslation();
  const { metricStore, dashboardStore } = useStore();
  const metric = metricStore.instance;
  const [open, setOpen] = React.useState(false);
  const [today] = React.useState(() => DateTime.now());
  const first = DateTime.fromMillis(metric.firstSeen);
  const day = first.toFormat(
    first.year === today.year ? 'LLL d' : 'LLL d, yyyy',
  );
  const label = t('First seen {{day}}', { day });
  const selected = toGridDay(metric.firstSeen);

  return (
    <>
      <PopoverPanel
        open={open}
        onOpenChange={setOpen}
        placement="bottomLeft"
        className="m-dr__menu"
        content={
          <div role="menu">
            <p className="m-dr__field">{t('First seen')}</p>
            <div className="m-dr__picker">
              <Calendar
                selected={{ from: selected, to: selected }}
                picking="from"
                disableAfter={toGridDay(today.toMillis())}
                onPickDay={(d) => {
                  dashboardStore.resetDrillDownFilter();
                  metric.updateKey('firstSeen', fromGridDay(d));
                  setOpen(false);
                }}
              />
            </div>
          </div>
        }
      >
        <button
          type="button"
          className={`m-dr__trigger m-dr__trigger--subtle${open ? ' is-open' : ''}`}
          aria-expanded={open}
          aria-label={label}
        >
          <CalendarDays size={14} aria-hidden="true" />
          <span className="m-dr__value">{label}</span>
          <ChevronDown size={13} className="m-dr__caret" aria-hidden="true" />
        </button>
      </PopoverPanel>
      <MenuButton<string>
        ariaLabel={t('Days followed')}
        value={String(metric.retentionDays)}
        onChange={(v) => {
          dashboardStore.resetDrillDownFilter();
          metric.update({ retentionDays: Number(v) as RetentionDays });
          metric.updateKey('hasChanged', true);
        }}
        options={RETENTION_DAYS.map((n) => ({
          value: String(n),
          label: t('{{n}} days', { n }),
        }))}
      />
    </>
  );
}

export default observer(RetentionStart);
