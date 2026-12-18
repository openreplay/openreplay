import { makeAutoObservable } from 'mobx';

import { spotService } from 'App/services';
import { UpdateSpotRequest } from 'App/services/spotService';

import { Spot } from './types/spot';

export default class SpotStore {
  isLoading: boolean = false;

  spots: Spot[] = [];

  currentSpot: Spot | null = null;

  page: number = 1;

  filter: 'all' | 'shared' | 'own' = 'all';

  query: string = '';

  total: number = 0;

  counts: { all: number; mine: number } | null = null;

  limit: number = 12;

  accessKey: string | undefined = undefined;

  pubKey: { value: string; expiration: number } | null = null;

  order: 'asc' | 'desc' = 'desc';

  accessError = false;

  tenantHasSpots = false;

  constructor() {
    makeAutoObservable(this);
  }

  setAccessError(error: boolean) {
    this.accessError = error;
  }

  /** Bumped per open spot, so an answer for one that was left is dropped. */
  private spotRequest = 0;

  clearCurrent = () => {
    this.spotRequest += 1;
    this.currentSpot = null;
    this.pubKey = null;
    this.accessKey = undefined;
  };

  withLoader<T>(fn: () => Promise<T>): Promise<T> {
    this.setLoading(true);
    return fn().finally(() => {
      this.setLoading(false);
    });
  }

  setAccessKey(key: string) {
    this.accessKey = key;
  }

  setSpots(spots: Spot[]) {
    this.spots = spots;
  }

  setCurrentSpot(spot: Spot) {
    this.currentSpot = spot;
  }

  setFilter(filter: 'all' | 'shared' | 'own') {
    this.filter = filter;
  }

  setQuery(query: string) {
    this.query = query;
  }

  setOrder(order: 'asc' | 'desc') {
    this.order = order;
  }

  setPage(page: number) {
    this.page = page;
  }

  setLoading(loading: boolean) {
    this.isLoading = loading;
  }

  setTotal(total: number) {
    this.total = total;
  }

  setCounts(counts: { all: number; mine: number } | null) {
    this.counts = counts;
  }

  private fetchSeq = 0;

  /** Search, tabs, sort and pager can overlap: only the latest response applies. */
  fetchSpots = async () => {
    const seq = ++this.fetchSeq;
    const filters = {
      page: this.page,
      filterBy: this.filter,
      query: this.query,
      order: this.order,
      limit: this.limit,
    } as const;

    const { spots, tenantHasSpots, total, counts } = await this.withLoader(() =>
      spotService.fetchSpots(filters),
    );
    if (seq !== this.fetchSeq) return;
    this.setSpots(spots.map((spot: any) => new Spot(spot)));
    this.setTotal(total);
    this.setCounts(counts ?? null);
    this.setTenantHasSpots(tenantHasSpots);
  };

  /** Every spot the current search returns, across pages. */
  fetchAllSpotRefs = async (): Promise<{ id: string; title: string }[]> => {
    const { filter: filterBy, query, order, limit } = this;
    const refs: { id: string; title: string }[] = [];
    for (let page = 1; ; page++) {
      const { spots, total } = await spotService.fetchSpots({
        page,
        filterBy,
        query,
        order,
        limit,
      });
      refs.push(
        ...spots.map((spot: any) => ({ id: spot.id, title: spot.name })),
      );
      if (!spots.length || refs.length >= total) return refs;
    }
  };

  setTenantHasSpots(hasSpots: boolean) {
    this.tenantHasSpots = hasSpots;
  }

  /** Resolves to null when another spot was opened in the meantime. */
  async fetchSpotById(id: string, key?: string) {
    const request = ++this.spotRequest;
    this.setAccessError(false);
    try {
      const response = await this.withLoader(() =>
        spotService.fetchSpot(id, key),
      );
      if (request !== this.spotRequest) return null;

      const spotInst = new Spot({ ...response.spot, id });
      this.setCurrentSpot(spotInst);

      return spotInst;
    } catch (e) {
      if (request !== this.spotRequest) return null;
      // a network failure carries no response
      const status = e?.cause?.status;
      if (status === 401 || status === 403) {
        this.setAccessError(true);
      }
      throw e;
    }
  }

  async addComment(spotId: string, comment: string, userName: string) {
    await this.withLoader(async () => {
      await spotService.addComment(
        spotId,
        { comment, userName },
        this.accessKey,
      );
      const spot = this.currentSpot;
      if (spot) {
        spot.comments!.push({
          text: comment,
          user: userName,
          createdAt: new Date().toISOString(),
        });
        this.setCurrentSpot(spot);
      }
    });
  }

  async deleteSpot(spotIds: string[]) {
    await this.withLoader(() => spotService.deleteSpot(spotIds));
    this.spots = this.spots.filter(
      (spot) => spotIds.findIndex((s) => s === spot.spotId) === -1,
    );
    this.total -= spotIds.length;
    await this.fetchSpots();
  }

  async updateSpot(spotId: string, data: UpdateSpotRequest) {
    await this.withLoader(() => spotService.updateSpot(spotId, data));
    if (data.name !== undefined) {
      const updatedSpots = this.spots.map((s) => {
        if (s.spotId === spotId) {
          s.title = data.name!;
        }
        return s;
      });
      this.setSpots(updatedSpots);
    }
  }

  async getVideo(id: string) {
    return await this.withLoader(() => spotService.getVideo(id));
  }

  setPubKey(key: { value: string; expiration: number }) {
    this.pubKey = key;
  }

  /**
   * @param expiration - in seconds
   * @param id - spot id string
   * */
  generateKey = async (id: string, expiration: number) => {
    try {
      const { key } = await this.withLoader(() =>
        spotService.generateKey(id, expiration),
      );
      this.setPubKey(key);
      return key;
    } catch (e) {
      console.error('couldnt generate pubkey');
    }
  };

  getPubKey = async (id: string) => {
    try {
      const { key } = await this.withLoader(() => spotService.getKey(id));
      this.setPubKey(key);
    } catch (e) {
      console.error('no pubkey', e);
    }
  };

  checkIsProcessed = async (id: string) => {
    try {
      const { status } = await this.withLoader(() =>
        spotService.checkProcessingStatus(id, this.accessKey),
      );

      return status === 'processed';
    } catch (e) {
      console.error('couldnt check status', e);
      return false;
    }
  };
}
