/**
 * @jest-environment-options {"url": "https://example.com/"}
 */
import APIClient from '../../app/api_client';
import ENV from '../../env';

jest.mock('../../env', () => ({
  __esModule: true,
  default: {
    API_EDP: '',
    NODE_ENV: 'test',
  },
}));

interface UrlTestCase {
  description: string;
  edp: string;
  path: string;
  expectedUrl: string;
}

describe('APIClient URL Replacer Logic', () => {
  let client: APIClient;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    client = new APIClient();

    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({}),
    } as Response);
    global.fetch = fetchMock as any;
    (window as any).fetch = fetchMock;

    client.getJwt = jest.fn(() => null);
    client.setOnUpdateJwt(jest.fn());
    // Use setSiteIdCheck instead of forceSiteId to properly mock site ID
    client.setSiteIdCheck(() => ({ siteId: '2' }));

    const localStorageMock = {
      getItem: jest.fn(() => null),
      setItem: jest.fn(),
      removeItem: jest.fn(),
      clear: jest.fn(),
      length: 0,
      key: jest.fn(),
    };
    Object.defineProperty(global, 'localStorage', {
      value: localStorageMock,
      writable: true,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const testCases: UrlTestCase[] = [
    // Standard non-SaaS deployment
    {
      description: 'Non-SaaS: sessions/search with v2',
      edp: 'https://example.com/api',
      path: '/sessions/search',
      expectedUrl: 'https://example.com/v2/api/2/sessions/search',
    },
    // Standard SaaS (api.openreplay.com is obvious edge case)
    {
      description: 'SaaS: sessions/search with .com/v2',
      edp: 'https://api.openreplay.com',
      path: '/sessions/search',
      expectedUrl: 'https://api.openreplay.com/v2/2/sessions/search',
    },
    // Custom domain with "api" in hostname (regression test for URL corruption bug)
    {
      description: 'Custom domain with api in hostname',
      edp: 'https://api-custom-subdomain.example.com/api',
      path: '/sessions/search',
      expectedUrl: 'https://api-custom-subdomain.example.com/v2/api/2/sessions/search',
    },
    // Cards endpoint
    {
      description: 'Cards endpoint with site ID',
      edp: 'https://example.com/api',
      path: '/cards',
      expectedUrl: 'https://example.com/v2/api/2/cards',
    },
    // Dashboards endpoint on SaaS
    {
      description: 'SaaS: dashboards endpoint',
      edp: 'https://api.openreplay.com',
      path: '/dashboards',
      expectedUrl: 'https://api.openreplay.com/v2/2/dashboards',
    },
    {
      description: 'Alerts endpoint with site ID',
      edp: 'https://example.com/api',
      path: '/alerts/triggers',
      expectedUrl: 'https://example.com/v2/api/2/alerts/triggers',
    },
    {
      description: 'SaaS: alerts endpoint',
      edp: 'https://api.openreplay.com',
      path: '/alerts/5',
      expectedUrl: 'https://api.openreplay.com/v2/2/alerts/5',
    },
    {
      description: 'Notifications endpoint without site ID',
      edp: 'https://example.com/api',
      path: '/notifications/count',
      expectedUrl: 'https://example.com/v2/api/notifications/count',
    },
    {
      description: 'SaaS: notifications view',
      edp: 'https://api.openreplay.com',
      path: '/notifications/view',
      expectedUrl: 'https://api.openreplay.com/v2/notifications/view',
    },
    {
      description: 'Agent notifications with explicit project ID',
      edp: 'https://example.com/api',
      path: '/2/notifications',
      expectedUrl: 'https://example.com/v2/api/2/notifications',
    },
    {
      description: 'Projects list',
      edp: 'https://example.com/api',
      path: '/projects',
      expectedUrl: 'https://example.com/v2/api/projects',
    },
    {
      description: 'SaaS: project gdpr',
      edp: 'https://api.openreplay.com',
      path: '/5/gdpr',
      expectedUrl: 'https://api.openreplay.com/v2/5/gdpr',
    },
    {
      description: 'Metadata with implicit site ID',
      edp: 'https://example.com/api',
      path: '/metadata',
      expectedUrl: 'https://example.com/v2/api/2/metadata',
    },
    {
      description: 'Metadata rename with explicit project ID',
      edp: 'https://example.com/api',
      path: '/5/metadata/1',
      expectedUrl: 'https://example.com/v2/api/5/metadata/1',
    },
    {
      description: 'Account scope',
      edp: 'https://example.com/api',
      path: '/account/scope',
      expectedUrl: 'https://example.com/v2/api/account/scope',
    },
    {
      description: 'Account password stays on chalice',
      edp: 'https://example.com/api',
      path: '/account/password',
      expectedUrl: 'https://example.com/api/account/password',
    },
    {
      description: 'User modules',
      edp: 'https://example.com/api',
      path: '/users/modules',
      expectedUrl: 'https://example.com/v2/api/users/modules',
    },
    {
      description: 'SaaS: team member ownership',
      edp: 'https://api.openreplay.com',
      path: '/client/members/3/owner',
      expectedUrl: 'https://api.openreplay.com/v2/client/members/3/owner',
    },
    {
      description: 'Assist credentials without site ID',
      edp: 'https://example.com/api',
      path: '/assist/credentials',
      expectedUrl: 'https://example.com/v2/api/assist/credentials',
    },
    {
      description: 'Integration status without site ID',
      edp: 'https://example.com/api',
      path: '/integration/status',
      expectedUrl: 'https://example.com/v2/api/integration/status',
    },
    {
      description: 'SaaS: integration status',
      edp: 'https://api.openreplay.com',
      path: '/integration/status',
      expectedUrl: 'https://api.openreplay.com/v2/integration/status',
    },
    {
      description: 'Audit trail actions',
      edp: 'https://example.com/api',
      path: '/trails/actions',
      expectedUrl: 'https://example.com/v2/api/trails/actions',
    },
    {
      description: 'OTel logs search',
      edp: 'https://example.com/api',
      path: '/PROJECT_ID/logs/search',
      expectedUrl: 'https://example.com/v2/api/2/logs/search',
    },
    {
      description: 'SaaS: OTel logs facets',
      edp: 'https://api.openreplay.com',
      path: '/PROJECT_ID/logs/facets',
      expectedUrl: 'https://api.openreplay.com/v2/2/logs/facets',
    },
    {
      description: 'Ingest key revoke',
      edp: 'https://example.com/api',
      path: '/PROJECT_ID/ingest-keys/7',
      expectedUrl: 'https://example.com/v2/api/2/ingest-keys/7',
    },
    {
      description: 'Spot list at the origin root',
      edp: 'https://example.com/api',
      path: '/spot/spots',
      expectedUrl: 'https://example.com/spot/spots',
    },
    {
      description: 'Spot comment with an access key',
      edp: 'https://example.com/api',
      path: '/spot/spots/12/comment?key=abc',
      expectedUrl: 'https://example.com/spot/spots/12/comment?key=abc',
    },
    {
      description: 'SaaS: spot list',
      edp: 'https://api.openreplay.com',
      path: '/spot/spots',
      expectedUrl: 'https://api.openreplay.com/spot/spots',
    },
    {
      description: 'Smart issues at the origin root',
      edp: 'https://example.com/api',
      path: '/v2/smart-issues/2/search',
      expectedUrl: 'https://example.com/v2/smart-issues/2/search',
    },
    {
      description: 'SaaS: smart issues',
      edp: 'https://api.openreplay.com',
      path: '/v2/smart-issues/2',
      expectedUrl: 'https://api.openreplay.com/v2/smart-issues/2',
    },
    {
      description: 'Kai at the origin root',
      edp: 'https://example.com/api',
      path: '/kai/2/chats',
      expectedUrl: 'https://example.com/kai/2/chats',
    },
    {
      description: 'Saved search under a project',
      edp: 'https://example.com/api',
      path: '/PROJECT_ID/sessions/search/saved/4',
      expectedUrl: 'https://example.com/v2/api/2/sessions/search/saved/4',
    },
    {
      description: 'Card chart under a project',
      edp: 'https://example.com/api',
      path: '/PROJECT_ID/cards/9/chart',
      expectedUrl: 'https://example.com/v2/api/2/cards/9/chart',
    },
    {
      description: 'Integration under an explicit project ID',
      edp: 'https://example.com/api',
      path: '/5/integration/jira',
      expectedUrl: 'https://example.com/v2/api/5/integration/jira',
    },
    {
      description: 'Person whose id starts with kai',
      edp: 'https://example.com/api',
      path: '/PROJECT_ID/users/kaitlyn%40example.com',
      expectedUrl: 'https://example.com/v2/api/2/users/kaitlyn%40example.com',
    },
    {
      description: 'Activity of a person whose id starts with spot',
      edp: 'https://example.com/api',
      path: '/PROJECT_ID/users/spotify-1/activity',
      expectedUrl: 'https://example.com/v2/api/2/users/spotify-1/activity',
    },
    {
      description: 'Person whose id starts with smart-issues',
      edp: 'https://example.com/api',
      path: '/PROJECT_ID/users/smart-issues-fan',
      expectedUrl: 'https://example.com/v2/api/2/users/smart-issues-fan',
    },
  ];

  describe.each(testCases)('URL Construction', (testCase) => {
    test(testCase.description, async () => {
      ENV.API_EDP = testCase.edp;

      await client.fetch(testCase.path, {}, 'POST');

      expect(fetchMock).toHaveBeenCalledWith(
        testCase.expectedUrl,
        expect.any(Object)
      );
    });
  });

  test('SaaS: account deletion stays on chalice', async () => {
    ENV.API_EDP = 'https://api.openreplay.com';

    await client.fetch('/client/members', undefined, 'DELETE');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.openreplay.com/client/members',
      expect.any(Object)
    );
  });

  test.each([
    '/PROJECT_ID/users/../../client/new_api_key?/activity',
    '/PROJECT_ID/users/..%2f..%2fprojects%2f2',
    '/PROJECT_ID/users/%2E%2e/conditions',
    '/cards/..\\assist\\sessions\\1',
    '/sessions/.\t./replay',
  ])('Refuses a path an id steers to another route: %j', async (path) => {
    ENV.API_EDP = 'https://example.com/api';

    await expect(client.fetch(path, {}, 'POST')).rejects.toThrow(
      'Invalid request path'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('Dots inside an id or in the query pass', async () => {
    ENV.API_EDP = 'https://example.com/api';

    await client.fetch('/PROJECT_ID/users/j..doe.@a.com?next=../..', undefined, 'GET');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/v2/api/2/users/j..doe.@a.com?next=../..',
      expect.any(Object)
    );
  });
});
