import { DateRange } from '@/ui/inputs/DateRange';
import { observer } from 'mobx-react-lite';
import React from 'react';
import { useTranslation } from 'react-i18next';

import { CUSTOM_RANGE } from 'App/dateRange';
import { useStore } from 'App/mstore';
import {
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  RETENTION_DAYS,
  addDays,
  startOfDay,
} from 'App/mstore/types/retention';

const pastDays = (n: number) => addDays(startOfDay(Date.now()), -n);

/** A retention card's time: a window whose first day is the cohort's, two
    weeks at most, where other cards have their date range. */
function RetentionWindow() {
  const { t } = useTranslation();
  const { metricStore, dashboardStore } = useStore();
  const metric = metricStore.instance;
  const preset = RETENTION_DAYS.find(
    (n) => n === metric.retentionDays && metric.firstSeen === pastDays(n),
  );

  const onChange = (p: any) => {
    dashboardStore.resetDrillDownFilter();
    if (p.rangeName !== CUSTOM_RANGE) {
      const n = Number(p.rangeName);
      metric.update({ firstSeen: pastDays(n), retentionDays: n });
      return;
    }
    const from = startOfDay(p.start);
    const days = Math.round((startOfDay(p.end) - from) / 86_400_000);
    metric.update({
      firstSeen: from,
      retentionDays: Math.min(
        MAX_RETENTION_DAYS,
        Math.max(MIN_RETENTION_DAYS, days),
      ),
    });
  };

  return (
    <DateRange
      variant="subtle"
      period={{
        rangeName: preset ? String(preset) : CUSTOM_RANGE,
        start: metric.firstSeen,
        end: addDays(metric.firstSeen, metric.retentionDays),
      }}
      onChange={onChange}
      options={RETENTION_DAYS.map((n) => ({
        value: String(n),
        label: t('Past {{n}} days', { n }),
      }))}
      resting={String(RETENTION_DAYS[0])}
      maxDays={MAX_RETENTION_DAYS}
    />
  );
}

export default observer(RetentionWindow);
