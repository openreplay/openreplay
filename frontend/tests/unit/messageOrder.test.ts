import { describe, expect, test } from '@jest/globals';

import { fixMessageOrder } from '../../../player/src/web/messages/messageOrder';
import { MType } from '../../../player/src/web/messages';

type Msg = { tp: number; time: number; tabId: string; [k: string]: any };

function msg(tp: number, time: number, extra: Record<string, any> = {}): Msg {
  return { tp, time, tabId: 'tab1', ...extra };
}

/**
 * Broken message slice from a real customer session (Deel).
 * All messages share time=887. The original order has AdoptedSS and
 * non-DOM messages before CreateDocument, which breaks DOM replay.
 */
const brokenCustomerSlice: Msg[] = [
  { tp: 9999, tabId: '', time: 887 },
  { tp: 122, url: 'https://app.example.com/', referrer: '', navigationStart: 1774356183369, documentTitle: 'Example App', time: 887, tabId: 'tab1' },
  { tp: 5, width: 1920, height: 911, time: 887, tabId: 'tab1' },
  { tp: 55, hidden: false, time: 887, tabId: 'tab1' },
  { tp: 49, frames: -1, ticks: -1, totalJSHeapSize: 341963595, usedJSHeapSize: 238719147, time: 887, tabId: 'tab1' },
  { tp: 6, x: 0, y: 0, time: 887, tabId: 'tab1' },
  { tp: 76, sheetID: 15, id: 0, time: 887, tabId: 'tab1' },
  { tp: 74, sheetID: 15, rule: '.widget-1 { --base-accent: rgb(120, 86, 255); }', index: 0, time: 887, tabId: 'tab1' },
  { tp: 76, sheetID: 16, id: 0, time: 887, tabId: 'tab1' },
  { tp: 74, sheetID: 16, rule: '.widget-0 { --base-accent: rgb(120, 86, 255); }', index: 0, time: 887, tabId: 'tab1' },
  { tp: 7, time: 887, tabId: 'tab1' },
  { tp: 12, id: 0, name: 'lang', value: 'en', time: 887, tabId: 'tab1' },
  { tp: 12, id: 0, name: 'translate', value: 'no', time: 887, tabId: 'tab1' },
  { tp: 12, id: 0, name: 'class', value: 'notranslate', time: 887, tabId: 'tab1' },
  { tp: 12, id: 0, name: 'data-theme', value: 'rebrand-light', time: 887, tabId: 'tab1' },
  { tp: 12, id: 0, name: 'dir', value: 'ltr', time: 887, tabId: 'tab1' },
  { tp: 12, id: 0, name: 'style', value: '--dui-palette-mode: light;', time: 887, tabId: 'tab1' },
  { tp: 8, id: 1, parentID: 0, index: 0, tag: 'HEAD', svg: false, time: 887, tabId: 'tab1' },
  { tp: 9, id: 2, parentID: 1, index: 0, time: 887, tabId: 'tab1' },
  { tp: 14, id: 2, data: '\n    ', time: 887, tabId: 'tab1' },
  { tp: 9, id: 3, parentID: 1, index: 1, time: 887, tabId: 'tab1' },
  { tp: 14, id: 3, data: '\n    ', time: 887, tabId: 'tab1' },
  { tp: 8, id: 22, parentID: 1, index: 20, tag: 'STYLE', svg: false, time: 887, tabId: 'tab1' },
  { tp: 12, id: 22, name: 'data-styles', value: '', time: 887, tabId: 'tab1' },
  { tp: 9, id: 23, parentID: 22, index: 0, time: 887, tabId: 'tab1' },
  { tp: 15, id: 23, data: 'zapier-app{visibility:hidden}.hydrated{visibility:inherit}', time: 887, tabId: 'tab1' },
  { tp: 8, id: 37, parentID: 1, index: 34, tag: 'STYLE', svg: false, time: 887, tabId: 'tab1' },
  { tp: 9, id: 38, parentID: 37, index: 0, time: 887, tabId: 'tab1' },
  { tp: 15, id: 38, data: '@page { margin: 0 auto; }', time: 887, tabId: 'tab1' },
];

describe('fixMessageOrder', () => {
  test('puts the document ahead of what the tracker reports before it, and keeps the rest', () => {
    const msgs = [...brokenCustomerSlice];
    fixMessageOrder(msgs as any);
    const doc = brokenCustomerSlice.find((m) => m.tp === MType.CreateDocument);
    const rest = brokenCustomerSlice.filter((m) => m !== doc);
    // the leading placeholder belongs to no tab
    expect(msgs).toEqual([rest[0], doc, ...rest.slice(1)]);
  });

  test('keeps the order within a commit: indexes count on it', () => {
    const commit = [
      msg(MType.RemoveNode, 100, { id: 4 }),
      msg(MType.CreateElementNode, 100, { id: 7, parentID: 3, index: 2 }),
      msg(MType.MoveNode, 100, { id: 5, parentID: 3, index: 0 }),
      msg(MType.CreateElementNode, 100, { id: 6, parentID: 3, index: 1 }),
    ];
    expect(fixMessageOrder([...commit] as any)).toEqual(commit);
  });

  test('sorts by time, and leaves other tabs alone when a document moves', () => {
    const other = { ...msg(MType.RemoveNode, 200, { id: 1 }), tabId: 'tab2' };
    const [viewport, doc, late] = [
      msg(MType.SetViewportSize, 200),
      msg(MType.CreateDocument, 200),
      msg(MType.MouseMove, 300),
    ];
    const early = msg(MType.MouseMove, 100);
    expect(fixMessageOrder([late, other, viewport, doc, early] as any)).toEqual([
      early,
      other,
      doc,
      viewport,
      late,
    ]);
  });
});
