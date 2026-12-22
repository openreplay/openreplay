import unpack from '../../common/unpack';
import type { PlayerMsg } from '../../common/types';
import { fixMessageOrder } from './messageOrder';
import MFileReader from './MFileReader';
import TrackerReader from './TrackerReader';
import { MType } from './raw.gen';
import { detectProtoFormat, mayMixFormats, stripHeader } from './protoFormat';

export interface MobFileParserOptions {
  /** Breaks ties when the first file has no format header */
  trackerVersion?: string;
  /** Mobile recordings are always v1 whatever their header says, and every message carries an absolute timestamp */
  mobile?: boolean;
}

function normalizeReduxTime(msg: PlayerMsg, startTime: number) {
  const m = msg as PlayerMsg & { actionTime?: number };
  if (m.actionTime) {
    m.time = m.actionTime - startTime;
  } else {
    m.actionTime = m.time + startTime;
  }
}

/**
 * Turns a session's consecutive files (dom.mobs, dom.mobe, ...) into ordered player messages.
 * Format is detected from the first file; reader state carries over between files.
 * Shared by MessageLoader and the MCP app.
 */
export default class MobFileParser {
  private mfileReader: MFileReader | null = null;
  private trackerReader: TrackerReader | null = null;
  /** Format the next bytes are in; switches back and forth in mixed files */
  private current: 'v1' | 'v2' | null = null;
  private mixed = false;

  constructor(
    private readonly startTime: number,
    private readonly options: MobFileParserOptions = {},
  ) {}

  /** Part of the stream was unreadable: the rest of a v1 file, or a cut v2 batch. */
  get readError(): boolean {
    return !!this.mfileReader?.error || !!this.trackerReader?.cutBatch;
  }

  feed(rawBytes: Uint8Array): PlayerMsg[] {
    return this.parse(unpack(rawBytes));
  }

  /** Same as feed() for data that is already decompressed. */
  parse(data: Uint8Array): PlayerMsg[] {
    if (!this.current) {
      const { mobile, trackerVersion } = this.options;
      const version = mobile ? 1 : detectProtoFormat(data, trackerVersion);
      this.current = version === 1 ? 'v1' : 'v2';
      this.mixed = !mobile && mayMixFormats(trackerVersion);
    }
    if (this.mixed) return this.parseMixed(data);
    return this.current === 'v1' ? this.parseV1(data) : this.parseV2V3(data);
  }

  private v1Reader(): MFileReader {
    if (!this.mfileReader) {
      this.mfileReader = new MFileReader(new Uint8Array(0), this.startTime);
      this.mfileReader.stopAtV2Batch = this.mixed;
    }
    return this.mfileReader;
  }

  private v2Reader(): TrackerReader {
    if (!this.trackerReader) {
      this.trackerReader = new TrackerReader(this.startTime);
      this.trackerReader.stopAtV1Block = this.mixed;
    }
    return this.trackerReader;
  }

  private parseV2V3(data: Uint8Array): PlayerMsg[] {
    const reader = this.v2Reader();
    reader.append(stripHeader(data));
    return this.orderV2(reader.readBatch() as unknown as PlayerMsg[]);
  }

  private orderV2(messages: PlayerMsg[]): PlayerMsg[] {
    for (const msg of messages) {
      if (msg.tp === MType.Redux || msg.tp === MType.ReduxDeprecated) {
        normalizeReduxTime(msg, this.startTime);
      }
    }
    return fixMessageOrder(messages);
  }

  /** Each block goes to the reader of its format; every block opens with its own Timestamp and TabData. */
  private parseMixed(data: Uint8Array): PlayerMsg[] {
    const msgs: PlayerMsg[] = [];
    let sawV2 = false;
    let chunk: Uint8Array | null = data;
    while (chunk) {
      if (this.current === 'v1') {
        const reader = this.v1Reader();
        reader.append(chunk);
        reader.checkForIndexes();
        for (let m = reader.readNext(); m; m = reader.readNext()) {
          msgs.push(m as unknown as PlayerMsg);
        }
        chunk = null;
        if (reader.v2Ahead) {
          reader.v2Ahead = false;
          chunk = reader.takeRest();
          this.current = 'v2';
        } else {
          reader.releaseConsumed();
        }
      } else {
        sawV2 = true;
        const reader = this.v2Reader();
        reader.append(stripHeader(chunk));
        for (const m of reader.readBatch()) {
          msgs.push(m as unknown as PlayerMsg);
        }
        chunk = null;
        if (reader.v1Ahead) {
          reader.v1Ahead = false;
          chunk = reader.takeRest();
          this.current = 'v1';
          this.v1Reader().resumeBlock();
        }
      }
    }
    // a v18+ tracker talking to a v1-only backend writes plain v1 files
    return sawV2 ? this.orderV2(msgs) : this.orderV1(msgs);
  }

  private parseV1(data: Uint8Array): PlayerMsg[] {
    const reader = this.v1Reader();
    reader.append(data);
    reader.checkForIndexes();

    const msgs: PlayerMsg[] = [];
    for (let m = reader.readNext(); m; m = reader.readNext()) {
      msgs.push(m as unknown as PlayerMsg);
    }
    reader.releaseConsumed();

    if (this.options.mobile) {
      for (const msg of msgs) {
        const ts = (msg as { timestamp?: unknown }).timestamp;
        if (typeof ts === 'number') msg.time = ts - this.startTime;
      }
      return fixMessageOrder(msgs);
    }
    return this.orderV1(msgs);
  }

  private orderV1(msgs: PlayerMsg[]): PlayerMsg[] {
    let artificialStartTime = Infinity;
    for (const msg of msgs) {
      if (msg.tp === MType.Redux || msg.tp === MType.ReduxDeprecated) {
        normalizeReduxTime(msg, this.startTime);
      }
      if (msg.tp === MType.CreateDocument && msg.time < artificialStartTime) {
        artificialStartTime = msg.time;
      }
    }
    if (artificialStartTime === Infinity) artificialStartTime = 0;

    // Anything without a time is moved to the first document creation so it isn't applied before it
    if (artificialStartTime !== 0) {
      let broken = 0;
      for (const msg of msgs) {
        if (!msg.time) {
          msg.time = artificialStartTime;
          broken++;
        }
      }
      if (broken > 0) console.warn('Broken timestamp messages', broken);
    }

    return fixMessageOrder(msgs);
  }
}
