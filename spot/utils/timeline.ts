export interface Pause {
  start: number;
  end: number | null;
}

/** ms into the recorded video, or null when the video was paused then */
export function videoTime(
  time: number,
  startTs: number,
  pauses: Pause[],
): number | null {
  let paused = 0;
  for (const p of pauses) {
    if (time < p.start) break;
    if (p.end === null || time <= p.end) return null;
    paused += p.end - p.start;
  }
  return time - startTs - paused;
}

/**
 * Keep the events that fall inside the saved video and put them on its clock:
 * the pauses are cut out and a trimmed video starts at the trim point.
 */
export function toVideoClock<T extends { time: number }>(
  events: T[],
  startTs: number,
  pauses: Pause[],
  crop: [number, number] | null,
): T[] {
  const [from, to] = crop && crop[0] + crop[1] > 0 ? crop : [0, Infinity];
  const kept: T[] = [];
  for (const e of events) {
    const t = videoTime(e.time, startTs, pauses);
    if (t !== null && t >= from && t <= to) {
      kept.push({ ...e, time: startTs + t - from });
    }
  }
  return kept;
}
