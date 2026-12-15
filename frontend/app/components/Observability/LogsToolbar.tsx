import { IconButton } from '@/ui/actions/IconButton';
import { Button } from '@/ui/actions/button';
import '@/ui/filters/display-menu.css';
import { Input } from '@/ui/inputs/input';
import { Switch } from '@/ui/inputs/switch';
import { Segmented } from '@/ui/inputs/toggle-group';
import '@/ui/overlays/dialogs.css';
import { Modal } from '@/ui/overlays/modal';
import { PopoverPanel } from '@/ui/overlays/popover';
import { toast } from '@/ui/overlays/toast';
import { Download, LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { OtelLog } from 'App/services/OtelLogsService';
import { CSV_BOM, saveBlob } from 'App/utils/download';

import '../SmartAlerts/segments/segment-drawer.css';
import {
  EXPORT_LIMIT,
  type ExportFormat,
  SearchChangedError,
  clockLabel,
  compactCount,
  exportFileName,
  exportLines,
  sameLogDay,
} from './logs-logic';

export interface ExportControlProps {
  /** lines matching, the export takes the newest EXPORT_LIMIT */
  total: number;
  /** false when no histogram counted the lines past the loaded ones */
  totalKnown: boolean;
  /** lines loaded so far */
  loaded: number;
  /** loads what the export needs and hands it over */
  collect: (signal: AbortSignal) => Promise<readonly OtelLog[]>;
  from: number;
  to: number;
  columns: readonly string[];
  ruleCount: number;
  zone: string;
}

export function ExportControl({
  total,
  totalKnown,
  loaded,
  collect,
  from,
  to,
  columns,
  ruleCount,
  zone,
}: ExportControlProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<ExportFormat>('csv');
  const [job, setJob] = useState<AbortController | null>(null);
  const busy = job != null;
  useEffect(() => () => job?.abort(), [job]);
  const n = Math.min(total, EXPORT_LIMIT);
  const capped = total > EXPORT_LIMIT;
  const span = t('{{from}} to {{to}}', {
    from: clockLabel(from, true, zone),
    to: clockLabel(to, !sameLogDay(from, to, zone), zone),
  });
  const cancel = () => {
    job?.abort();
    setJob(null);
  };
  const download = async () => {
    const ctl = new AbortController();
    setJob(ctl);
    try {
      const lines = await collect(ctl.signal);
      if (ctl.signal.aborted) return;
      const body = exportLines(t, lines, format, columns);
      const blob = new Blob(format === 'csv' ? [CSV_BOM, body] : [body], {
        type: format === 'csv' ? 'text/csv' : 'application/x-ndjson',
      });
      saveBlob(blob, exportFileName(from, to, format, zone));
      setOpen(false);
    } catch (e) {
      if (ctl.signal.aborted) return;
      // the popover stays open to try again
      toast.error(
        e instanceof SearchChangedError
          ? t('The search changed, export again.')
          : t('Some lines could not load, so nothing was exported'),
      );
    } finally {
      setJob((j) => (j === ctl ? null : j));
    }
  };
  const content = (
    <div className="m-dm m-logs__export">
      <div className="m-dm__section">
        <p className="m-dm__heading">{t('Export lines')}</p>
        <p className="m-logs__export-what">
          {ruleCount > 0
            ? t('{{n}} lines, {{span}}, with {{f}} filters.', {
                n: compactCount(n),
                count: n,
                span,
                f: ruleCount,
              })
            : t('{{n}} lines, {{span}}.', {
                n: compactCount(n),
                count: n,
                span,
              })}
        </p>
        {/* not a label: a click on it would press the first segment */}
        <div className="m-dm__row">
          <span className="m-dm__label">{t('Format')}</span>
          <Segmented<ExportFormat>
            ariaLabel={t('Format')}
            value={format}
            onChange={setFormat}
            options={[
              {
                value: 'csv',
                label: 'CSV',
                title: t(
                  'The table as shown: time, the columns on, the message',
                ),
              },
              {
                value: 'json',
                label: 'JSON',
                title: t('Every field of every line, one per row'),
              },
            ]}
          />
        </div>
        <p className="m-logs__export-note">
          {format === 'csv'
            ? t('Time, the columns on screen, and the message.')
            : t('Every field of each line, one line per row.')}
          {capped
            ? ` ${t('The newest {{n}} of {{total}}; narrow the window for the rest.', { n: compactCount(EXPORT_LIMIT), total: compactCount(total) })}`
            : ''}
        </p>
      </div>
      <div className="m-dm__foot m-logs__export-foot">
        {busy ? (
          <>
            <span className="m-logs__export-progress">
              <LoaderCircle size={13} className="m-spin" aria-hidden="true" />
              {totalKnown
                ? t('{{shown}} of {{total}}', {
                    shown: Math.min(loaded, n).toLocaleString('en-US'),
                    total: n.toLocaleString('en-US'),
                  })
                : t('{{n}} lines', {
                    n: loaded.toLocaleString('en-US'),
                    count: loaded,
                  })}
            </span>
            <Button onClick={cancel}>{t('Cancel')}</Button>
          </>
        ) : (
          <Button
            variant="primary"
            disabled={n === 0}
            onClick={() => void download()}
          >
            <Download size={13} />
            {t('Download')}
          </Button>
        )}
      </div>
    </div>
  );
  return (
    <PopoverPanel
      open={open}
      onOpenChange={(o) => {
        if (!o) cancel();
        setOpen(o);
      }}
      placement="bottomRight"
      content={content}
    >
      <IconButton
        icon={<Download size={15} />}
        label={t('Export')}
        open={open}
      />
    </PopoverPanel>
  );
}

export function SaveViewDialog({
  open,
  onSave,
  onCancel,
}: {
  open: boolean;
  onSave: (name: string, shared: boolean) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName('');
      setShared(false);
    }
  }
  const commit = () => {
    const next = name.trim();
    if (next) onSave(next, shared);
  };
  return (
    <Modal
      width={440}
      title={t('Save as view')}
      open={open}
      onCancel={onCancel}
      okText={t('Save view')}
      okDisabled={!name.trim()}
      onOk={commit}
    >
      <Input
        autoFocus
        value={name}
        placeholder={t('e.g. Checkout errors')}
        aria-label={t('New name')}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
        maxLength={80}
      />
      <label className="m-sd__row m-viewshare">
        <Switch checked={shared} onCheckedChange={setShared} />
        <span>{t('Share with the team')}</span>
      </label>
    </Modal>
  );
}
