import type { MenuItem } from '@/ui/actions/dropdown-menu';
import type { TFunction } from 'i18next';
import { Columns3, Copy } from 'lucide-react';
import React from 'react';

import { copyWithToast } from 'App/lib/use-copy';

import { termMenuItems } from './termMenu';

export interface ValueMenuInput {
  /** the rule key the value filters by; null when it filters nothing */
  filterKey: string | null;
  name: string;
  value: string;
  state?: 'in' | 'out';
  onTerm: (
    key: string,
    value: string,
    operator: 'is' | 'isNot',
    on: boolean,
  ) => void;
  /** the view on screen can show the key as a column */
  column?: { on: boolean; onToggle: () => void };
  /** after Filter by and Exclude */
  extra?: readonly MenuItem[];
  /** the API can leave this value out */
  canExclude?: boolean;
}

/** One menu for every value on Observability: Filter by, Exclude, Copy value,
    Add column. */
export function buildValueMenu(
  t: TFunction,
  {
    filterKey,
    name,
    value,
    state,
    onTerm,
    column,
    extra,
    canExclude = true,
  }: ValueMenuInput,
): MenuItem[] {
  const menu: MenuItem[] = [];
  if (filterKey) {
    const k = filterKey;
    menu.push(
      ...termMenuItems(
        t,
        `${name}: ${value}`,
        state,
        (op, on) => onTerm(k, value, op, on),
        canExclude,
      ),
    );
  }
  if (extra?.length) menu.push(...extra, { key: 'd2', type: 'divider' });
  menu.push({
    key: 'copy',
    icon: <Copy size={14} />,
    label: t('Copy value'),
    onClick: () => void copyWithToast(value, t('Copied')),
  });
  if (filterKey && column)
    menu.push({
      key: 'col',
      icon: <Columns3 size={14} />,
      label: column.on ? t('Remove column') : t('Add column'),
      onClick: column.onToggle,
    });
  return menu;
}

/** The toast for a filter set from a drawer on the list behind it. */
export function behindNotice(
  t: TFunction,
  list: string,
  label: string,
  value: string,
  operator: 'is' | 'isNot',
  on: boolean,
): string {
  const what = `${label}: ${value}`;
  if (!on) return t('{{list}} no longer filtered by {{what}}', { list, what });
  return operator === 'is'
    ? t('{{list}} filtered by {{what}}', { list, what })
    : t('{{list}} now excludes {{what}}', { list, what });
}
