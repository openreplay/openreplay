import { describe, expect, jest, test } from '@jest/globals';
import React, { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';

import {
  catalogue,
  suggestionEntries,
} from '../../app/components/Observability/logs-logic';
import { PickerBody } from '../../app/components/shared/FilterEditor/FilterPicker';
import { TooltipProvider } from '../../app/ui/overlays/tooltip';

jest.mock('react-i18next', () => ({
  ...(jest.requireActual('react-i18next') as object),
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) =>
      k.replace(/{{(\w+)}}/g, (_, n) => String(o?.[n] ?? '')),
  }),
}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const t = ((k: string, o?: Record<string, string>) =>
  k.replace(/{{(\w+)}}/g, (_, n) => o?.[n] ?? '')) as any;

async function picker(query: string) {
  const picked: string[] = [];
  const free: string[] = [];
  const commit: { current: (() => void) | null } = { current: null };
  const known = [
    { source: 'log', key: 'exception.type', count: 3 },
    { source: 'log_global', key: 'ServiceName', count: 9 },
    { source: 'resource', key: 'k8s.pod.name', value: 'service-a-1', count: 5 },
  ] as const;
  const found = async (text: string) =>
    suggestionEntries(
      t,
      known.filter((r) =>
        ('value' in r ? r.value : r.key).toLowerCase().includes(text),
      ),
    );
  function Host() {
    const ref = useRef<(() => void) | null>(null);
    commit.current = () => ref.current?.();
    return (
      <TooltipProvider>
        <PickerBody
          entries={catalogue(t, null)}
          onPick={(e) => picked.push(e.id)}
          query={query}
          onQueryChange={() => {}}
          hideSearch
          commitRef={ref}
          freeText={{ label: 'Message contains', onPick: (x) => free.push(x) }}
          found={found}
        />
      </TooltipProvider>
    );
  }
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<Host />));
  const rows = () =>
    [...host.querySelectorAll('[role=menuitem]')].map((b) => b.textContent);
  // past the found source's pause
  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
  const unmount = () => act(async () => root.unmount());
  return { picked, free, commit, rows, settle, unmount };
}

describe('the search with found rows', () => {
  test('a found key named like the text leaves Enter on the message search', async () => {
    const p = await picker('exception');
    await p.settle();
    expect(p.rows()).toEqual([
      'Message contains “exception”',
      'ExceptionAttributes',
    ]);
    await act(async () => p.commit.current?.());
    expect(p.free).toEqual(['exception']);
    expect(p.picked).toEqual([]);
    await p.unmount();
  });

  test('found rows come after the local matches; a local key named leads', async () => {
    const p = await picker('service');
    await p.settle();
    expect(p.rows()).toEqual([
      'ServiceLog',
      'Pod is service-a-1Values',
      'Message contains “service”',
    ]);
    await act(async () => p.commit.current?.());
    expect(p.picked).toEqual(['log.service']);
    await p.unmount();
  });
});
