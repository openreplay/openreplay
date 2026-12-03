import Logger from '../../logger';
import type { Message } from './message.gen';
import type { RawMessage } from './raw.gen';
import { MType, VALID_TP_SET } from './raw.gen';
import RawMessageReader from './RawMessageReader.gen';
import { headerVersion, startsV2Batch, v1BlockTab } from './protoFormat';
import rewriteMessage from './rewriter/rewriteMessage';

const INDEX_SIZE = 8;
const TOP_BYTE = 2 ** 56;

// TODO: composition instead of inheritance
// nextIndex() and readNext() here use the buf and p protected properties,
export default class MFileReader extends RawMessageReader {
  /** Index of the last message read; later messages with a lower index are duplicates */
  private lastIndex: number = -1;

  private currentTime: number = 0;

  public error: boolean = false;

  private noIndexes: boolean = false;
  private headerSkipped: boolean = false;
  private indexesDetected: boolean = false;

  /** Stop before a v2 batch (mixed files, see mayMixFormats); v2Ahead tells why reading stopped. */
  public stopAtV2Batch = false;
  public v2Ahead = false;
  /** Mixed files interleave v1 batches of several tabs, each with its own indexes */
  private batchTab: string | null = null;
  private lastIndexByTab = new Map<string, number>();

  constructor(
    data: Uint8Array,
    private startTime?: number,
    private logger = console,
  ) {
    super(data);
  }

  /** An unreadable message only loses the rest of its file: files start on a message boundary. */
  append(buf: Uint8Array): void {
    if (this.error) {
      this.p = this.buf.length;
      this.error = false;
    }
    super.append(buf);
  }

  public checkForIndexes() {
    // 8-byte header (0xff x7 + version byte) — skip it
    if (!this.headerSkipped && headerVersion(this.buf, this.p)) {
      this.skip(8);
      this.headerSkipped = true;
    }

    // After header, detect if data has 8-byte LE indexes before each message.
    // If the byte at current position is NOT a valid message type, it's an index.
    if (!this.indexesDetected) {
      this.indexesDetected = true;
      if (this.p + 8 < this.buf.length) {
        const firstByte = this.buf[this.p];
        // Index bytes form a LE uint64; first byte of an index is typically
        // a small number (1, 2, ...) that could also be a valid tp.
        // But byte[8] after the index should also be a valid tp.
        // If firstByte is a valid tp, check if treating it as an index
        // produces a valid tp at position p+8.
        if (!VALID_TP_SET.has(firstByte)) {
          // Not a valid tp → must be an index
          this.noIndexes = false;
        } else {
          // Small sequential index (1, 2, ...) vs message content:
          // If the 8-byte value is small AND byte[p+8] is a valid tp, likely has indexes
          const id = this.readIndexAt(this.p);
          const byteAfterIndex = this.buf[this.p + 8];
          if (id <= 0xffffffffffff && VALID_TP_SET.has(byteAfterIndex)) {
            this.noIndexes = false;
          } else {
            this.noIndexes = true;
          }
        }
      } else {
        this.noIndexes = true;
      }
    }
  }

  /** The next bytes are a v1 block that came after v2 batches (always indexed). */
  resumeBlock(): void {
    this.headerSkipped = true;
    this.indexesDetected = true;
    this.noIndexes = false;
  }

  /** At a v1 batch of another tab, checks duplicates against that tab's last index. */
  private trackTab(): void {
    if (!this.stopAtV2Batch) return;
    const tab = v1BlockTab(this.buf, this.p);
    if (tab === null || tab === this.batchTab) return;
    if (this.batchTab !== null) {
      this.lastIndexByTab.set(this.batchTab, this.lastIndex);
    }
    this.lastIndex = this.lastIndexByTab.get(tab) ?? -1;
    this.batchTab = tab;
  }

  /**
   * A batch's Timestamp and TabData take indexes the tab's previous batch already used
   * (the backend counts them, the tracker doesn't). They set time and tab, so they are read.
   */
  private headerAhead(): boolean {
    if (!this.stopAtV2Batch) return false;
    const tp = this.buf[this.p + INDEX_SIZE];
    return tp === MType.Timestamp || tp === MType.TabData;
  }

  private readIndexAt(pos: number): number {
    const b = this.buf;
    return (
      b[pos] +
      b[pos + 1] * 0x100 +
      b[pos + 2] * 0x10000 +
      b[pos + 3] * 0x1000000 +
      b[pos + 4] * 0x100000000 +
      b[pos + 5] * 0x10000000000 +
      b[pos + 6] * 0x1000000000000 +
      b[pos + 7] * TOP_BYTE
    );
  }

  private hasIndexAt(pos: number): boolean {
    return pos + INDEX_SIZE <= this.buf.length;
  }

  private nextIndex(): number {
    return this.noIndexes || !this.hasIndexAt(this.p) ? 0 : this.readIndexAt(this.p);
  }

  /**
   * Reads the messages from byteArray, returns null if read ended
   * will reset to last correct pointer if encountered bad read
   * (i.e mobfile was split in two parts and it encountered partial message)
   * then will proceed to read next message when next mobfile part will be added
   * via super.append
   * */
  private readRawMessage(): RawMessage | null {
    const start = this.p;
    if (this.stopAtV2Batch && startsV2Batch(this.buf, start)) {
      this.v2Ahead = true;
      return null;
    }
    try {
      if (!this.noIndexes) {
        if (!this.hasIndexAt(this.p)) return null;
        this.skip(INDEX_SIZE);
      }
      const msg = super.readMessage();
      if (msg === null) {
        // keep the index too, so the message is re-read whole after append()
        this.p = start;
      }
      return msg;
    } catch (e) {
      this.logger.error('Read message error:', e);
      this.error = true;
      return null;
    }
  }

  currentTab = 'back-compatability';

  readNext(): (Message & { tabId: string; _index?: number }) | null {
    for (;;) {
      if (this.error || !this.hasNextByte()) {
        return null;
      }

      let skipped = 0;
      this.trackTab();
      let index = this.nextIndex();
      while (
        !this.noIndexes &&
        this.lastIndex >= 0 &&
        this.hasIndexAt(this.p) &&
        index < this.lastIndex &&
        !this.headerAhead()
      ) {
        if (!this.readRawMessage()) {
          return null;
        }
        skipped++;
        this.trackTab();
        index = this.nextIndex();
      }
      if (skipped > 0) {
        Logger.log(`Openreplay: skipped ${skipped} out-of-order messages`);
      }

      const rMsg = this.readRawMessage();
      if (!rMsg) {
        return null;
      }
      if (!this.noIndexes) {
        this.lastIndex = Math.max(this.lastIndex, index);
      }

      if (rMsg.tp === MType.TabData) {
        this.currentTab = rMsg.tabId;
        continue;
      }
      if (rMsg.tp === MType.Timestamp) {
        if (!this.startTime) {
          this.startTime = rMsg.timestamp;
        }
        this.currentTime = rMsg.timestamp - this.startTime;
        return {
          tp: 9999,
          tabId: '',
          time: this.currentTime,
        } as unknown as Message & { tabId: string };
      }

      const msg = rewriteMessage(rMsg) as Message & {
        tabId: string;
        _index?: number;
      };
      // mobile streams have no Timestamp messages; MobFileParser times them from msg.timestamp
      msg.time = this.currentTime;
      msg.tabId = this.currentTab;
      if (!this.noIndexes) {
        msg._index = index;
      }
      return msg;
    }
  }
}
