// @ts-nocheck
import { jest, describe, test, expect, beforeEach, afterEach } from '@jest/globals'
import Analytics from '../index.js'

describe('Analytics in tracker mode', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    globalThis.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 })
  })
  afterEach(() => {
    jest.useRealTimers()
    delete globalThis.fetch
  })

  test('reset() on logout keeps sending events while the tracker records', async () => {
    const analytics = new Analytics({
      ingestPoint: 'https://ingest.example.com',
      projectKey: 'key',
      getToken: () => 'session-token',
      notStandalone: true,
    })
    analytics.identify('user-1')
    analytics.track('before-logout')
    analytics.reset()
    analytics.track('after-logout')
    await jest.advanceTimersByTimeAsync(5000)

    const sent = globalThis.fetch.mock.calls.map(([, opts]) => JSON.parse(opts.body).data)
    expect(sent.flatMap((d) => d.events.map((e) => e.name))).toEqual(['before-logout', 'after-logout'])
    expect(sent[0].user_actions.map((a) => [a.type, a.user_id])).toEqual([['identity', 'user-1']])
  })
})
