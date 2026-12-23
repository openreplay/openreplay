import type { PlayerMsg } from '../../common/types';

import TrackerBinaryReader from './TrackerBinaryReader.gen';
import { MType } from './raw.gen';
import { BATCH_METADATA, startsV1Block, startsV2Batch } from './protoFormat';
import rewriteMessage from './rewriter/rewriteMessage';

export type BatchKind = 'player' | 'assets' | 'devtools' | 'analytics';
type TsPlaceholder = { tp: 9999; time: number };
type ReadMessage = PlayerMsg | TsPlaceholder;
/** A batch's header (the tracker numbers its messages), and where its messages start. */
type Batch = {
  timestamp: number;
  pageNo: number;
  firstIndex: number;
  at: number;
};

const byRecordedOrder = (a: Batch, b: Batch) =>
  a.timestamp - b.timestamp ||
  a.pageNo - b.pageNo ||
  a.firstIndex - b.firstIndex;

/** Batches can land in the file in another order than the tracker made them, also ones with the same timestamp. */
function orderBatches(messages: ReadMessage[], batches: Batch[]) {
  if (batches.every((b, i) => !i || byRecordedOrder(batches[i - 1], b) <= 0)) {
    return messages;
  }
  const parts = batches.map((batch, i) => ({
    batch,
    messages: messages.slice(batch.at, batches[i + 1]?.at),
  }));
  parts.sort((a, b) => byRecordedOrder(a.batch, b.batch));
  return messages
    .slice(0, batches[0].at)
    .concat(...parts.map((part) => part.messages));
}

export default class TrackerReader {
  private currentTime = 0;
  private currentTab = '';
  private reader = new TrackerBinaryReader();

  /** Stop before a sink-written v1 block (mixed files, see mayMixFormats); v1Ahead tells why reading stopped. */
  public stopAtV1Block = false;
  public v1Ahead = false;

  /** A batch cut short by a killed writer was dropped. */
  public cutBatch = false;

  constructor(private startTime: number) {}

  append = (data: Uint8Array) => {
    this.reader.append(data);
  };

  takeRest(): Uint8Array {
    return this.reader.takeRest();
  }

  /**
   * Append new data and parse all complete messages available so far.
   * Returns { kind, messages } — 'player' (version=2) or 'assets' (version=3).
   */
  readBatch(): ReadMessage[] {
    const messages: ReadMessage[] = [];
    const batches: Batch[] = [];
    let batchStart = this.reader.position - 1;
    let batchMessages = 0;

    while (this.reader.hasNextByte()) {
      if (this.stopAtV1Block && this.reader.lookahead(startsV1Block)) {
        this.v1Ahead = true;
        break;
      }
      let opensBatch = false;
      if (this.reader.nextByte === BATCH_METADATA) {
        batchMessages = messages.length;
        opensBatch = this.reader.lookahead(startsV2Batch);
        if (opensBatch) batchStart = this.reader.position;
      }
      const raw = this.reader.readMessage();
      if (!raw) {
        // a batch can't start inside another one: this one was cut, not still arriving
        if (!this.reader.seek(batchStart, startsV2Batch)) break;
        messages.length = batchMessages;
        this.cutBatch = true;
        continue;
      }
      if (opensBatch) {
        const header = this.reader.batchMetaMessages.at(-1);
        batches.push({ ...header, at: messages.length });
      }

      if (raw.tp === MType.Timestamp) {
        const ts = (raw as { tp: number; timestamp: number }).timestamp;
        this.currentTime = ts - this.startTime;
        this.reader.time = this.currentTime;
        messages.push({
          tp: 9999,
          time: this.currentTime,
        });
        continue;
      }

      if (raw.tp === MType.TabData) {
        this.currentTab = (raw as { tp: number; tabId: string }).tabId;
        this.reader.tabId = this.currentTab;
        continue;
      }

      // its own tabId field is overwritten by the batch's tab, as before
      if (raw.tp === MType.TabChange) raw.tabId = this.currentTab;
      messages.push(rewriteMessage(raw) as PlayerMsg);
    }
    this.reader.releaseConsumed();
    return orderBatches(messages, batches);
  }
}
