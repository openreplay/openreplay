import { Tooltip } from '@/ui/overlays/tooltip';
import { useTranslation } from 'react-i18next';

export interface MoreCountProps {
  hidden: readonly string[];
  /** opens the full list; without it the count only has its tooltip */
  onOpen?: () => void;
}

export function MoreCount({ hidden, onOpen }: MoreCountProps) {
  const { t } = useTranslation();
  if (hidden.length === 0) return null;
  const style = {
    fontSize: 'var(--m-text-xs)',
    color: 'var(--m-content-muted)',
    cursor: onOpen ? 'pointer' : 'default',
    flex: 'none',
  };
  return (
    <Tooltip title={hidden.join(', ')} delay={200}>
      {onOpen ? (
        <button
          type="button"
          style={style}
          onClick={onOpen}
          aria-label={t('More details')}
        >
          +{hidden.length}
        </button>
      ) : (
        <span style={style}>+{hidden.length}</span>
      )}
    </Tooltip>
  );
}
