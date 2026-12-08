import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { spotService } from 'App/services';

import SpotStore from '../../app/mstore/spotStore';

jest.mock('App/services', () => ({
  spotService: { fetchSpot: jest.fn() },
}));

const fetchSpot = spotService.fetchSpot as jest.Mock<any>;
const answer = (name: string) => ({
  spot: { name, duration: 1000, createdAt: '2026-01-01T00:00:00Z' },
});

describe('SpotStore.fetchSpotById', () => {
  let store: SpotStore;
  beforeEach(() => {
    fetchSpot.mockReset();
    store = new SpotStore();
  });

  it('drops the answer for a spot that was left before it loaded', async () => {
    let resolveFirst: (v: any) => void = () => {};
    fetchSpot.mockImplementationOnce(
      () => new Promise((resolve) => (resolveFirst = resolve)),
    );
    fetchSpot.mockImplementationOnce(() => Promise.resolve(answer('second')));

    const first = store.fetchSpotById('1');
    store.clearCurrent(); // the page was left
    await store.fetchSpotById('2');
    resolveFirst(answer('first'));

    expect(await first).toBeNull();
    expect(store.currentSpot?.title).toBe('second');
  });

  it('rejects without throwing on its own for a failure with no response', async () => {
    fetchSpot.mockImplementationOnce(() =>
      Promise.reject(new TypeError('Failed to fetch')),
    );
    await expect(store.fetchSpotById('1')).rejects.toThrow('Failed to fetch');
    expect(store.accessError).toBe(false);
  });

  it('flags an access error on 401 and clears it on the next load', async () => {
    fetchSpot.mockImplementationOnce(() =>
      Promise.reject(new Error('nope', { cause: { status: 401 } })),
    );
    await expect(store.fetchSpotById('1')).rejects.toThrow();
    expect(store.accessError).toBe(true);

    fetchSpot.mockImplementationOnce(() => Promise.resolve(answer('ok')));
    await store.fetchSpotById('1');
    expect(store.accessError).toBe(false);
  });
});
