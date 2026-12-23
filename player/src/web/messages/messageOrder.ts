import type { PlayerMsg } from '../../common/types';
import { MType } from './raw.gen';

/**
 * Stable sort by `time`. Messages with one timestamp come from one tracker commit and keep their order:
 * the indexes in them count on it. Only a new document goes first in its tab, because on start the
 * tracker reports the viewport and the document's adopted stylesheets ahead of it.
 */
export function fixMessageOrder(msgs: PlayerMsg[]): PlayerMsg[] {
  const n = msgs.length;
  // Each `time` read once: messages come in dozens of shapes, so reads in the
  // sort comparator are slow. Files are almost always in order already.
  let times = new Float64Array(n);
  let inOrder = true;
  let hasNaN = false;
  for (let i = 0; i < n; i++) {
    const t = msgs[i].time;
    times[i] = t;
    if (t !== t) hasNaN = true;
    else if (i > 0 && t < times[i - 1]) inOrder = false;
  }
  if (hasNaN) {
    msgs.sort((a, b) => a.time - b.time);
    for (let i = 0; i < n; i++) times[i] = msgs[i].time;
  } else if (!inOrder) {
    const order: number[] = new Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort((a, b) => times[a] - times[b] || a - b);
    const src = msgs.slice();
    const sorted = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      msgs[k] = src[order[k]];
      sorted[k] = times[order[k]];
    }
    times = sorted;
  }

  for (let i = 1; i < n; i++) {
    const { tp, tabId } = msgs[i];
    if (tp !== MType.CreateDocument) continue;
    let first = i;
    for (let k = i - 1; k >= 0 && times[k] === times[i]; k--) {
      if (msgs[k].tabId === tabId) first = k;
    }
    if (msgs[first].tp === MType.CreateDocument) continue;
    msgs.splice(first, 0, ...msgs.splice(i, 1));
  }

  return msgs;
}

export function sortIframes(m1, m2) {
  if (
    m1.time === m2.time &&
    [MType.CreateIFrameDocument, MType.CreateElementNode].includes(m1.tp) &&
    [MType.CreateIFrameDocument, MType.CreateElementNode].includes(m2.tp)
  ) {
    if (m1.frameID === m2.id) return 1;
    if (m1.id === m2.frameID) return -1;
  }
  return 0;
}
