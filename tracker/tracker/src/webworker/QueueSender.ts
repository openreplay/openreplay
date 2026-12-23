import type { DataType } from '../common/interaction.js'
import { outageDelay } from '../common/retry.js'

const INGEST_PATH = '/v1/web/i'
const KEEPALIVE_SIZE_LIMIT = 64 << 10 // 64 kB
const DEFAULT_COMPRESSION_THRESHOLD = 24 * 1000
// bytes that may wait for an ingest that is down
const MAX_BACKLOG = 10e6
// tries after the quick ones for an ingest that never took a batch: it may be blocked for good
const UNPROVEN_TRIES = 10

/** gzip is available in DedicatedWorkerGlobalScope wherever it exists at all. */
const CAN_COMPRESS = typeof CompressionStream !== 'undefined'

interface QueueEntry {
  /** Position in the session's batch order — also the `batch=` number on the wire. */
  seq: number
  batch: Uint8Array
  dataType: DataType
  split?: number
  /** Closing/unload: send the bytes as they are, don't spend time on gzip. */
  raw: boolean
}

/**
 * Strictly FIFO. One batch is in flight at a time and the next one only starts
 * once it lands, so the order batches are handed to push() is the order they hit
 * the network.
 *
 * That ordering used to be breakable: compression happened on the main thread via
 * a postMessage round-trip, and the return leg (plus every `skipCompression`
 * batch) called sendBatch() directly, bypassing the queue. A big batch waiting on
 * gzip could therefore be overtaken by smaller ones behind it — the ingest sink
 * appends batches in arrival order, so a late DOM snapshot lands after the
 * mutations that depend on it and the replay is broken. Compressing here removes
 * both the round-trip and the bypass.
 */
export default class QueueSender {
  private attemptsCount = 0
  private readonly queue: Array<QueueEntry> = []
  /** Entry currently being compressed or fetched; nothing else may start. */
  private inFlight: QueueEntry | null = null
  /** True once the in-flight entry's fetch has actually been started. */
  private inFlightDispatched = false
  /** Bumped whenever an in-flight compression is abandoned, so a late gzip result
   *  from a superseded attempt is ignored instead of sent out of turn. */
  private compressionEpoch = 0
  private readonly ingestURL
  private token: string | null = null
  private stopped = false
  private lastSeq = 0
  private compressionThreshold = DEFAULT_COMPRESSION_THRESHOLD
  // Running total of bytes held by in-flight fetches that set keepalive: true.
  // Browsers cap this at 64 KB per fetch group; exceeding it makes fetch() throw
  // synchronously, so we track it here and fall back to keepalive: false.
  private inflightKeepaliveBytes = 0
  private delivered = false
  private retired = false
  /** The backlog was dropped; the session restarts from a snapshot once the ingest answers. */
  private dropped = false
  private resend: (() => void) | null = null

  constructor(
    ingestBaseURL: string,
    private onUnauthorised: () => any,
    private onFailure: (reason: string) => any,
    private readonly MAX_ATTEMPTS_COUNT = 10,
    private readonly ATTEMPT_TIMEOUT = 250,
    private readonly pageNo?: number,
    compressionThreshold?: number,
  ) {
    this.ingestURL = ingestBaseURL + INGEST_PATH
    if (typeof compressionThreshold === 'number') {
      this.compressionThreshold = compressionThreshold
    }
  }

  public getQueueStatus() {
    return this.queue.length === 0 && this.inFlight === null
  }

  setCompressionThreshold(threshold: number) {
    this.compressionThreshold = threshold
  }

  authorise(token: string): void {
    this.token = token
    this.pump()
  }

  push(batch: Uint8Array, dataType: DataType = 'player', split?: number, raw = false): void {
    if (this.stopped || this.dropped) return
    this.queue.push({ seq: ++this.lastSeq, batch, dataType, split, raw })
    if (this.inOutage() && this.queue.reduce((n, e) => n + e.batch.length, 0) > MAX_BACKLOG) {
      this.dropped = true
      this.queue.length = 0
    }
    this.pump()
  }

  /** The quick retries are used up and the in-flight batch waits for the ingest to come back. */
  private inOutage(): boolean {
    return this.attemptsCount > this.MAX_ATTEMPTS_COUNT
  }

  /** A newer session has its own snapshot: what is left here gets the quick retries only. */
  retire(): void {
    this.retired = true
    this.onUnauthorised = this.onFailure = () => {}
  }

  /** The browser is back online: no need to sit out the wait. */
  retryNow(): void {
    this.attemptsCount = Math.min(this.attemptsCount, this.MAX_ATTEMPTS_COUNT + 1)
    this.resend?.()
  }

  /** Starts the next batch, if the line is free. */
  private pump(): void {
    if (this.stopped || this.inFlight !== null || this.token === null || this.queue.length === 0) return
    const entry = this.queue.shift() as QueueEntry
    this.inFlight = entry
    this.inFlightDispatched = false

    if (entry.raw || !CAN_COMPRESS || entry.batch.length <= this.compressionThreshold) {
      this.dispatch(entry, entry.batch, false)
      return
    }
    const epoch = ++this.compressionEpoch
    void this.gzip(entry.batch)
      .then((compressed) => {
        // Superseded by an urgent drain (or a reset) while we were compressing.
        if (this.compressionEpoch !== epoch || this.inFlight !== entry) return
        this.dispatch(entry, compressed, true)
      })
      .catch(() => {
        if (this.compressionEpoch !== epoch || this.inFlight !== entry) return
        this.dispatch(entry, entry.batch, false)
      })
  }

  private async gzip(batch: Uint8Array): Promise<Uint8Array> {
    const stream = new Blob([batch as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'))
    return new Uint8Array(await new Response(stream).arrayBuffer())
  }

  /** An entry is done with (sent, or given up on). Only the in-flight one frees the
   *  line: entries flushAll sent alongside it must not start the next batch early. */
  private settle(entry: QueueEntry): void {
    if (this.inFlight !== entry) return
    this.attemptsCount = 0
    this.inFlight = null
    this.inFlightDispatched = false
    if (this.dropped) this.onUnauthorised()
    else this.pump()
  }

  private retry(
    entry: QueueEntry, body: Uint8Array, isCompressed: boolean, reason: string, isDown: boolean,
  ): void {
    if (this.inFlight !== entry) {
      // flushAll sent it next to the in-flight one: back to its place in the line
      entry.raw = false
      const at = this.queue.findIndex((e) => e.seq > entry.seq)
      this.queue.splice(at === -1 ? this.queue.length : at, 0, entry)
      this.pump()
      return
    }
    const slowTries = !isDown || this.retired ? 0 : this.delivered ? Infinity : UNPROVEN_TRIES
    if (this.attemptsCount >= this.MAX_ATTEMPTS_COUNT + slowTries) {
      this.onFailure(`Failed to send batch after ${this.attemptsCount} attempts.`)
      // The line stays blocked on purpose: dropping this batch would let later
      // ones through out of order.
      return
    }
    this.attemptsCount++
    const wait = this.inOutage()
      ? outageDelay(this.attemptsCount - this.MAX_ATTEMPTS_COUNT - 1)
      : this.ATTEMPT_TIMEOUT * this.attemptsCount
    const bodyCopy = new Uint8Array(body)
    this.resend = () => {
      clearTimeout(timer)
      this.resend = null
      this.dispatch(entry, bodyCopy, isCompressed, reason)
    }
    const timer = setTimeout(this.resend, wait)
  }

  // would be nice to use Beacon API, but it is not available in WebWorker
  private dispatch(entry: QueueEntry, body: Uint8Array, isCompressed: boolean, retrySuffix = ''): void {
    if (body.length === 0) {
      console.error('OpenReplay: refusing to send 0-byte batch.', {
        seq: entry.seq,
        dataType: entry.dataType,
        isCompressed,
      })
      this.settle(entry)
      return
    }

    if (this.inFlight === entry) {
      this.inFlightDispatched = true
    }

    const headers = {
      Authorization: `Bearer ${this.token as string}`,
      DataType: entry.dataType,
    } as Record<string, string>

    if (isCompressed) {
      headers['Content-Encoding'] = 'gzip'
    }

    /**
     * sometimes happen during assist connects for some reason
     * */
    if (this.token === null) {
      if (this.stopped) return
      setTimeout(() => this.dispatch(entry, body, isCompressed, 'newToken'), 500)
      return
    }

    const useKeepalive =
      body.length < KEEPALIVE_SIZE_LIMIT &&
      this.inflightKeepaliveBytes + body.length <= KEEPALIVE_SIZE_LIMIT
    if (useKeepalive) {
      this.inflightKeepaliveBytes += body.length
    }
    let released = false
    const releaseKeepalive = () => {
      if (useKeepalive && !released) {
        released = true
        this.inflightKeepaliveBytes -= body.length
      }
    }

    // its simply more human readable even if this looks like boilerplate code
    let url = this.ingestURL
    url += `?batch=${this.pageNo ?? 0}`
    url += `_${entry.seq}`
    url += `_${body.byteLength}`
    url += `_${useKeepalive ? 'kyes' : 'kno'}`
    if (retrySuffix) {
      url += `_${retrySuffix}`
    }
    // Visual megabatch: backend slices [0,split)=player, [split,end)=assets.
    if (entry.split !== undefined) {
      url += `&split=${entry.split}`
    }

    fetch(url, {
      // @ts-ignore
      body,
      method: 'POST',
      headers,
      keepalive: useKeepalive,
    })
      .then((r: Record<string, any>) => {
        releaseKeepalive()
        r.body?.cancel().catch(() => {})
        if (r.status === 401) {
          // TODO: continuous session ?
          // The line stays stopped: onUnauthorised restarts the session with a new
          // sender, and nothing more may go out on the rejected token.
          this.token = null
          if (this.inFlight === entry) {
            this.inFlight = null
            this.inFlightDispatched = false
          }
          this.onUnauthorised()
          return
        }
        if (r.status >= 400) {
          // these are about the batch; the rest, also a 404 during a deploy, about the ingest
          const isDown = ![400, 403, 413].includes(r.status)
          this.retry(entry, body, isCompressed, `network:${r.status}`, isDown)
          return
        }
        this.delivered = true
        this.settle(entry)
      })
      .catch((e: Error) => {
        releaseKeepalive()
        console.warn('OpenReplay:', e)
        this.retry(entry, body, isCompressed, `reject:${e.message}`, true)
      })
  }

  /**
   * Unload path: get everything out now, uncompressed, still oldest-first. The
   * in-flight batch goes first — if it was mid-gzip its compression is abandoned
   * and the raw bytes are sent instead, so it can't end up behind the queue.
   * During an outage only a stop sends the backlog: the pointer leaving the page asks for this too.
   */
  flushAll(): void {
    if (this.token === null || (this.inOutage() && !this.stopped)) return
    const pending = this.queue.splice(0)
    const stuck = this.inFlight
    if (stuck !== null && !this.inFlightDispatched) {
      // Still compressing: abandon that and send the raw bytes, ahead of the rest.
      this.compressionEpoch++
      this.inFlight = null
      pending.unshift(stuck)
    }
    for (const entry of pending) {
      entry.raw = true
      this.dispatch(entry, entry.batch, false)
    }
  }

  clean() {
    // sending last batch and closing the shop
    this.stopped = true
    this.resend?.()
    this.flushAll()
    setTimeout(() => {
      this.token = null
      this.queue.length = 0
      this.inFlight = null
      this.inFlightDispatched = false
    }, 10)
  }
}
