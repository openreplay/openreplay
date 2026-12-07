import { describe, expect, it, jest } from '@jest/globals';
import { matchRoutes } from 'react-router';

import { dataManagement, withSiteId } from 'App/routes';
import AnalyticsService from 'App/services/AnalyticsService';

const ODD_IDS = ['javascriptsdk-&#39;disca19', 'a/b', 'what?x=1', '50%off'];

function serviceWithSpy() {
  const res = { json: async () => ({ data: {} }) };
  const call = () =>
    jest
      .fn<(path: string, body?: unknown) => Promise<typeof res>>()
      .mockResolvedValue(res);
  const client = { get: call(), post: call(), put: call(), delete: call() };
  return { service: new AnalyticsService(client as any), client };
}

describe('user page route', () => {
  it('keeps the :userId pattern and plain ids as they are', () => {
    expect(dataManagement.userPage()).toBe('/data-management/user/:userId');
    expect(dataManagement.userPage('user-123')).toBe(
      '/data-management/user/user-123',
    );
  });

  it.each(ODD_IDS)('round-trips %s through the router params', (id) => {
    const path = withSiteId(dataManagement.userPage(id), '65');
    expect(path).not.toContain('#');
    expect(path).not.toContain('?');
    const pattern = withSiteId(dataManagement.userPage(), ':siteId');
    const [match] = matchRoutes([{ path: pattern }], path) ?? [];
    expect(match?.params).toEqual({ siteId: '65', userId: id });
  });
});

describe('analytics service user paths', () => {
  it('leaves a plain id unchanged', async () => {
    const { service, client } = serviceWithSpy();
    await service.getUser('user-123');
    expect(client.get).toHaveBeenCalledWith('/PROJECT_ID/users/user-123');
  });

  it('encodes the id for get, activity, update and delete', async () => {
    const { service, client } = serviceWithSpy();
    const id = 'javascriptsdk-&#39;disca19';
    const path = '/PROJECT_ID/users/javascriptsdk-%26%2339%3Bdisca19';
    await service.getUser(id);
    await service.getUserActivity(id, {} as any);
    await service.updateUser(id, {});
    await service.deleteUser(id);
    expect(client.get).toHaveBeenCalledWith(path);
    expect(client.post.mock.calls[0][0]).toBe(`${path}/activity`);
    expect(client.put.mock.calls[0][0]).toBe(path);
    expect(client.delete).toHaveBeenCalledWith(path);
  });
});
