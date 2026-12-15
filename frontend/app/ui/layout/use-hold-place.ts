import { useCallback, useLayoutEffect, useRef } from 'react';

/** Holds what is under a filter bar in place while the bar above it grows or
    shrinks: a filter set from a chart, a facet or a key never moves the page.
    Spread `hold` on the area's pointer and key capture, `ref` on what
    follows the bar. */
export function useHoldPlace(filtered: boolean) {
  const below = useRef<HTMLDivElement>(null);
  const last = useRef<number | null>(null);
  const until = useRef(0);

  const scroller = () => {
    let el: HTMLElement | null = below.current?.parentElement ?? null;
    while (el && !/(auto|scroll)/.test(getComputedStyle(el).overflowY))
      el = el.parentElement;
    return el;
  };
  const place = () => {
    const el = below.current;
    const sc = scroller();
    if (!el || !sc) return null;
    return { sc, y: el.getBoundingClientRect().top };
  };
  const sync = useCallback(() => {
    const p = place();
    if (!p) return;
    const prev = last.current;
    last.current = p.y;
    if (prev != null && p.y !== prev && Date.now() < until.current) {
      p.sc.scrollTop += p.y - prev;
      let now = place()?.y ?? p.y;
      const short = now - prev;
      if (short > 0.5 && p.y > prev && below.current) {
        below.current.style.minHeight = `${below.current.offsetHeight + short}px`;
        p.sc.scrollTop += short;
        now = place()?.y ?? now;
      }
      last.current = now;
    }
  }, []);

  useLayoutEffect(sync);
  useLayoutEffect(() => {
    const sc = scroller();
    if (!sc || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(sync);
    ro.observe(sc);
    for (const c of Array.from(sc.children)) ro.observe(c);
    const seen = () => {
      last.current = place()?.y ?? last.current;
    };
    sc.addEventListener('scroll', seen, { passive: true });
    return () => {
      ro.disconnect();
      sc.removeEventListener('scroll', seen);
    };
  }, [sync]);

  const frame = useRef(0);
  const filteredRef = useRef(filtered);
  useLayoutEffect(() => {
    filteredRef.current = filtered;
    if (!filtered && below.current) below.current.style.minHeight = '';
  }, [filtered]);

  const hold = useCallback(() => {
    until.current = Date.now() + 700;
    const el = below.current;
    if (el && !el.style.minHeight) el.style.minHeight = `${el.offsetHeight}px`;
    cancelAnimationFrame(frame.current);
    const tick = () => {
      sync();
      if (Date.now() < until.current)
        frame.current = requestAnimationFrame(tick);
      // a press that added no filter (a page, a sort) keeps no height
      else if (!filteredRef.current && below.current)
        below.current.style.minHeight = '';
    };
    frame.current = requestAnimationFrame(tick);
  }, [sync]);
  return { ref: below, hold };
}
