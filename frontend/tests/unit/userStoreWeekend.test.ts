import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import userStore from '../../app/mstore/userStore';
import { userService } from '../../app/services';
import Account from '../../app/types/account';

jest.mock('../../app/services', () => ({
  userService: { updateSettings: jest.fn() },
}));

const updateSettings = jest.mocked(userService.updateSettings);

function deferred() {
  let resolve: any;
  let reject: any;
  const promise = new Promise<any>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const reply = (weekend: number[]) => ({ settings: { modules: [], weekend } });

describe('userStore.updateWeekend', () => {
  beforeEach(() => {
    updateSettings.mockReset();
    userStore.account = new Account({
      id: 'a',
      settings: { modules: [], weekend: [6, 0] },
    });
  });

  it('sends one save at a time and only the latest of the queued picks', async () => {
    const first = deferred();
    const last = deferred();
    updateSettings
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(last.promise);

    const a = userStore.updateWeekend([0, 3]);
    await flush();
    const b = userStore.updateWeekend([3, 4]);
    const c = userStore.updateWeekend([4, 5]);
    expect(userStore.weekend).toEqual([4, 5]);
    expect(updateSettings).toHaveBeenCalledTimes(1);

    first.resolve(reply([0, 3]));
    await a;
    expect(userStore.weekend).toEqual([4, 5]);

    await flush();
    expect(updateSettings).toHaveBeenCalledTimes(2);
    expect(updateSettings).toHaveBeenLastCalledWith({ weekend: [4, 5] });
    last.resolve(reply([4, 5]));
    await Promise.all([b, c]);
    expect(userStore.weekend).toEqual([4, 5]);
  });

  it('goes back to the days the server holds when the latest save fails', async () => {
    const first = deferred();
    const last = deferred();
    updateSettings
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(last.promise);

    const a = userStore.updateWeekend([0, 3]);
    await flush();
    userStore.updateWeekend([3, 4]);
    const c = userStore.updateWeekend([4, 5]);

    first.resolve(reply([0, 3]));
    await a;
    await flush();
    last.reject(new Error('400'));
    await expect(c).rejects.toThrow('400');
    expect(userStore.weekend).toEqual([0, 3]);
  });

  it('keeps a newer pick when an older save fails', async () => {
    const first = deferred();
    const last = deferred();
    updateSettings
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(last.promise);

    const a = userStore.updateWeekend([0, 3]);
    await flush();
    const b = userStore.updateWeekend([3, 4]);
    first.reject(new Error('500'));
    await expect(a).resolves.toBeUndefined();
    expect(userStore.weekend).toEqual([3, 4]);

    await flush();
    last.resolve(reply([3, 4]));
    await b;
    expect(userStore.weekend).toEqual([3, 4]);
  });

  it('rolls back a single failed pick', async () => {
    updateSettings.mockRejectedValueOnce(new Error('400'));
    await expect(userStore.updateWeekend([1, 2])).rejects.toThrow('400');
    expect(userStore.weekend).toEqual([6, 0]);
  });

  it('drops waiting picks once another account signs in', async () => {
    const first = deferred();
    updateSettings.mockReturnValueOnce(first.promise);

    const a = userStore.updateWeekend([0, 3]);
    await flush();
    const b = userStore.updateWeekend([3, 4]);
    userStore.account = new Account({
      id: 'b',
      settings: { modules: [], weekend: [5, 6] },
    });

    first.resolve(reply([0, 3]));
    await Promise.all([a, b]);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(userStore.weekend).toEqual([5, 6]);

    updateSettings.mockRejectedValueOnce(new Error('400'));
    await expect(userStore.updateWeekend([1, 2])).rejects.toThrow('400');
    expect(userStore.weekend).toEqual([5, 6]);
  });
});
