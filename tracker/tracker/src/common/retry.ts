/**
 * Wait before the n-th (0-based) try to reach an ingest that is down: 5 s, doubling up to a minute,
 * cut by up to half at random so that visitors don't all come back at once.
 */
export const outageDelay = (n: number): number =>
  Math.min(60_000, 5_000 * 2 ** n) * (1 - Math.random() / 2)
