import { Button, type ButtonProps } from '@/ui/actions/button';
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** The way out to the docs from a page with nothing on it yet; a new tab. */
export function DocsButton({
  href,
  variant = 'secondary',
}: {
  href: string;
  variant?: ButtonProps['variant'];
}) {
  const { t } = useTranslation();
  return (
    <Button asChild variant={variant}>
      <a href={href} target="_blank" rel="noreferrer">
        {t('Read the docs')}
        <ExternalLink size={13} aria-hidden="true" />
      </a>
    </Button>
  );
}
