import { categories, mutationTypes } from './types'

interface PeopleEvent {
  type: string
  user_id?: string
  timestamp: number
  payload: Record<string, any>
}

interface Event {
  name: string
  payload: Record<string, any>
  timestamp: number
}

/**
 * Creates batches of events, then sends them at intervals.
 */
class Batcher {
  private readonly autosendInterval = 5 * 1000
  private readonly retryTimeout = 3 * 1000
  private readonly retryLimit = 3
  private readonly apiEdp = '/v1/sdk/i'

  private batch = {
    [categories.people]: [] as PeopleEvent[],
    [categories.events]: [] as Event[],
  }
  private intervalId: any = null
  /** failed sends, in the order they were sent, until the next flush takes them */
  private requeued: { seq: number; snapshot: Record<string, any[]> }[] = []
  private sendSeq = 0
  private stopped = false
  private discarded = false
  private readonly abort = new AbortController()

  constructor(
    private readonly backendUrl: string,
    private readonly getToken: () => string | null,
    private readonly init: () => Promise<void>,
    private readonly standalone: boolean,
  ) {}

  getBatches() {
    this.takeRequeued()
    this.batch[categories.people] = this.dedupePeopleEvents()
    const finalData = {
      data: {
        [categories.people]: [...this.batch[categories.people]],
        [categories.events]: [...this.batch[categories.events]],
      },
    }
    return finalData
  }

  addEvent(event: any) {
    if (this.discarded) return
    this.batch[event.category].push(event.data)
  }

  sendImmediately(event: any) {
    const seq = ++this.sendSeq
    this.sendBatch({ data: { [event.category]: [event.data] } }, false, () =>
      this.requeue(seq, { [event.category]: [event.data] }),
    )
  }

  /**
   *
   * Essentially we're dividing the batch by identify events and squash all same category events into one in each part,
   * taking priority to the last one
   */
  dedupePeopleEvents() {
    const peopleEvents = this.batch[categories.people] as PeopleEvent[]
    const finalEvents = [] as PeopleEvent[]
    const currentPart = [] as PeopleEvent[]
    for (let event of peopleEvents) {
      if (event.type === 'identity') {
        if (currentPart.length > 0) {
          finalEvents.push(...this.squashPeopleEvents(currentPart), event)
          currentPart.length = 0
        } else {
          finalEvents.push(event)
        }
      } else {
        currentPart.push(event)
      }
    }
    if (currentPart.length > 0) {
      finalEvents.push(...this.squashPeopleEvents(currentPart))
    }

    return finalEvents
  }

  private squashPeopleEvents(events: PeopleEvent[]) {
    if (!events || events.length === 0) {
      return []
    }
    // keyed by type + user_id: the backend drops actions without a user_id, and merging
    // mutations aimed at different users would misattribute them
    const squashed = [] as PeopleEvent[]
    const indexByType = new Map<string, number>()

    for (let i = 0; i < events.length; i++) {
      const event = events[i]
      const eventKey = `${event.type}|${event.user_id ?? ''}`
      const prevIndex = indexByType.get(eventKey)
      // merging moves this mutation back to where the earlier one was queued, so skip it
      // when something queued in between touches the same keys (set, increment, set)
      if (prevIndex !== undefined && !this.touchedAfter(squashed, prevIndex, event)) {
        const prev = squashed[prevIndex]
        if (event.type === 'increment_property') {
          const previousValues = Object.entries(prev.payload)
          const currentValues = Object.entries(event.payload)
          const uniqueKeys = new Set<string>([...previousValues.map(([key]) => key), ...currentValues.map(([key]) => key)])
          const mergedPayload: Record<string, number> = {}
          uniqueKeys.forEach((key) => {
            const prevValue = typeof prev.payload[key] === 'number' ? prev.payload[key] : 0
            const currValue = typeof event.payload[key] === 'number' ? event.payload[key] : 0
            mergedPayload[key] = prevValue + currValue
          })
          squashed[prevIndex] = {
            type: event.type,
            user_id: event.user_id,
            timestamp: event.timestamp,
            payload: mergedPayload,
          }
          continue
        }
        // merge payloads, taking priority to the latest one; set_once is the
        // exception, the first value for a key is the one the backend would keep
        const payload =
          event.type === mutationTypes.setPropertyOnce
            ? { ...(event.payload ?? {}), ...(prev.payload ?? {}) }
            : { ...(prev.payload ?? {}), ...(event.payload ?? {}) }
        squashed[prevIndex] = {
          type: event.type,
          user_id: event.user_id,
          timestamp: event.timestamp,
          payload,
        }
      } else {
        indexByType.set(eventKey, squashed.length)
        squashed.push(event)
      }
    }

    return squashed
  }

  private touchedAfter(events: PeopleEvent[], index: number, event: PeopleEvent) {
    const keys = Object.keys(event.payload ?? {})
    for (let i = index + 1; i < events.length; i++) {
      const other = events[i]
      if ((other.user_id ?? '') !== (event.user_id ?? '')) {
        continue
      }
      if (
        !other.payload ||
        keys.some((key) => Object.prototype.hasOwnProperty.call(other.payload, key))
      ) {
        return true
      }
    }
    return false
  }

  private sendBatch(
    batch: Record<string, any>,
    keepalive = false,
    onTerminalFailure?: () => void,
  ) {
    if (this.stopped) {
      onTerminalFailure?.()
      return
    }
    const sentBatch = batch
    let attempts = 0
    const send = () => {
      // also ends retries scheduled before a discard
      if (this.discarded) return
      const token = this.getToken()
      if (!token) {
        // No token yet: keep the events so they go out once one is available.
        onTerminalFailure?.()
        return
      }
      attempts++
      return fetch(`${this.backendUrl}${this.apiEdp}`, {
        method: 'POST',
        signal: this.abort.signal,
        keepalive,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(sentBatch),
      })
        .then(async (response) => {
          if (response.status === 401) {
            const body = await response.json().catch(() => null)
            if (!this.standalone && body?.error === 'token expired') {
              // the tracker restarts with a new session token and calls restart()
              onTerminalFailure?.()
              this.stop(false)
              return
            }
            if (attempts < this.retryLimit) {
              return this.init().then(() => {
                send()
              })
            }
            onTerminalFailure?.()
            return
          }
          if (response.status === 403) {
            if (attempts < this.retryLimit) {
              return this.init().then(() => {
                send()
              })
            }
            onTerminalFailure?.()
            return
          }
          if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`)
          }
        })
        .catch(() => {
          if (attempts < this.retryLimit) {
            setTimeout(() => void send(), this.retryTimeout)
          } else {
            onTerminalFailure?.()
          }
        })
    }
    void send()
  }

  private paused = false

  private onVisibilityChange = () => {
    if (document.hidden) {
      // The tab may be closing; flush now with keepalive so buffered events
      // survive the transition instead of waiting for the (paused) interval.
      this.flush(true)
      this.paused = true
    } else {
      this.paused = false
    }
  }

  startAutosend() {
    if (this.intervalId) {
      clearInterval(this.intervalId)
    }
    this.paused = document.hidden
    document.addEventListener('visibilitychange', this.onVisibilityChange)
    this.intervalId = setInterval(() => {
      if (!this.paused) {
        this.flush()
      }
    }, this.autosendInterval)
  }

  flush(keepalive = false) {
    this.takeRequeued()
    const cats = Object.keys(this.batch)
    const isEmpty = cats.every((category) => this.batch[category].length === 0)
    if (isEmpty) {
      return
    }

    const batches = this.getBatches()
    // Snapshot what we're about to send so we can restore it if the request
    // ultimately fails, instead of dropping events the moment we clear the buffer.
    const snapshot = {
      [categories.people]: [...batches.data[categories.people]],
      [categories.events]: [...batches.data[categories.events]],
    }
    cats.forEach((key) => {
      this.batch[key] = []
    })
    const seq = ++this.sendSeq
    this.sendBatch(batches, keepalive, () => this.requeue(seq, snapshot))
  }

  private requeue(seq: number, snapshot: Record<string, any[]>) {
    if (this.discarded) {
      return
    }
    // two sends in flight can fail in either order; the older one still goes first
    const at = this.requeued.findIndex((r) => r.seq > seq)
    this.requeued.splice(at === -1 ? this.requeued.length : at, 0, { seq, snapshot })
  }

  /** failed events go back ahead of anything queued since, so the next flush retries them */
  private takeRequeued() {
    if (!this.requeued.length) return
    for (const cat of Object.values(categories)) {
      this.batch[cat] = [
        ...this.requeued.flatMap((r) => r.snapshot[cat] ?? []),
        ...this.batch[cat],
      ] as any[]
    }
    this.requeued = []
  }

  stop(flush = true) {
    if (flush) this.flush()
    if (this.intervalId) {
      clearInterval(this.intervalId)
      this.intervalId = null
    }
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    this.stopped = true
  }

  /** Drops queued events and aborts requests in flight; nothing is sent afterwards. */
  discard() {
    this.discarded = true
    this.abort.abort()
    this.batch[categories.people] = []
    this.batch[categories.events] = []
    this.requeued = []
    this.stopped = true
    if (this.intervalId) clearInterval(this.intervalId)
    this.intervalId = null
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
  }

  restart() {
    if (this.discarded) return
    this.stopped = false
    this.startAutosend()
  }
}

export default Batcher
