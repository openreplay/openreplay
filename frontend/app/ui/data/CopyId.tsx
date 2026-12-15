import { Tooltip } from '@/ui/overlays/tooltip';
import { Check, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useCopy } from 'App/lib/use-copy';

import './copy-id.css';

/** "Trace 4bf92f35" that copies the whole id. */
export function CopyId({
  noun,
  id,
  show = 8,
}: {
  noun: string;
  id: string;
  show?: number;
}) {
  const { t } = useTranslation();
  const { copy, done } = useCopy();
  const label = done
    ? t('Copied')
    : t('Copy the {{noun}} id: {{id}}', { noun: noun.toLowerCase(), id });
  return (
    <Tooltip title={label}>
      <button
        type="button"
        className="m-copyid"
        aria-label={label}
        onClick={() => void copy(id)}
      >
        <span className="m-copyid__noun">{noun}</span>
        <code className="m-copyid__id">{id.slice(0, show)}</code>
        {done ? (
          <Check
            size={13}
            className="m-mark m-copyid__glyph"
            aria-hidden="true"
          />
        ) : (
          <Copy size={13} className="m-copyid__glyph" aria-hidden="true" />
        )}
      </button>
    </Tooltip>
  );
}
