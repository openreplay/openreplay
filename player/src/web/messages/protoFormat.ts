/** 1 = legacy MFileReader stream, 2 = tracker player batches, 3 = tracker asset batches (read like 2) */
export type ProtoFormat = 1 | 2 | 3;

const HEADER_SIZE = 8;
const HEADER_V1 = 0xff;
const HEADER_V2 = 0xfe;
const HEADER_V3 = 0xfd;
const FIRST_V2_TRACKER_MAJOR = 18;

/** Version byte of the 8-byte mob header (7x 0xff + version), or 0 when there's no header. */
export function headerVersion(data: Uint8Array, offset = 0): number {
  if (data.length - offset < HEADER_SIZE) return 0;
  for (let i = offset; i < offset + 7; i++) {
    if (data[i] !== 0xff) return 0;
  }
  const v = data[offset + 7];
  return v === HEADER_V1 || v === HEADER_V2 || v === HEADER_V3 ? v : 0;
}

export function stripHeader(data: Uint8Array): Uint8Array {
  return headerVersion(data) ? data.subarray(HEADER_SIZE) : data;
}

function trackerMajor(trackerVersion?: string): number | null {
  const major = parseInt(trackerVersion ?? '', 10);
  return Number.isNaN(major) ? null : major;
}

/**
 * v2 trackers send their first batches as v1 when they flush before the start response
 * names the protocol. The sink re-encodes those as indexed v1 messages and writes them to
 * the same file as the raw v2 batches, under whichever header the session's first batch got.
 */
export function mayMixFormats(trackerVersion?: string): boolean {
  const major = trackerMajor(trackerVersion);
  return major === null || major >= FIRST_V2_TRACKER_MAJOR;
}

export const BATCH_METADATA = 81;
const TIMESTAMP = 0;
const TAB_DATA = 118;
// epoch ms (2001..2286): a varint read from the wrong place almost never lands here
const MIN_TS = 1e12;
const MAX_TS = 1e13;

let varintEnd = 0;
function varintAt(data: Uint8Array, p: number): number {
  let r = 0;
  let s = 1;
  for (let i = p; i < data.length && i < p + 10; i++) {
    const b = data[i];
    r += (b & 0x7f) * s;
    if (b < 0x80) {
      varintEnd = i + 1;
      return r;
    }
    s *= 128;
  }
  varintEnd = -1;
  return -1;
}

const lowIndex = (data: Uint8Array, p: number) =>
  data[p] +
  data[p + 1] * 0x100 +
  data[p + 2] * 0x10000 +
  data[p + 3] * 0x1000000;

/** A tracker batch (player, assets or devtools) starts at `p`: BatchMetadata with a plausible timestamp. */
export function startsV2Batch(data: Uint8Array, p: number): boolean {
  if (data[p] !== BATCH_METADATA) return false;
  const version = data[p + 1];
  if (version !== 2 && version !== 3 && version !== 4) return false;
  varintAt(data, p + 2); // pageNo
  if (varintEnd < 0) return false;
  varintAt(data, varintEnd); // firstIndex
  if (varintEnd < 0) return false;
  const zigzag = varintAt(data, varintEnd);
  if (
    varintEnd < 0 ||
    zigzag % 2 ||
    zigzag / 2 < MIN_TS ||
    zigzag / 2 >= MAX_TS
  )
    return false;
  const urlLength = varintAt(data, varintEnd);
  return varintEnd >= 0 && varintEnd + urlLength <= data.length;
}

// Where the tab id of the v1 block starting at `p` sits, or -1 when no block starts there.
// A sink-written v1 batch: every message has an 8-byte index (pageNo << 32 | n) and a batch
// opens with Timestamp then TabData under consecutive indexes of one page.
function v1BlockTabAt(data: Uint8Array, p: number): number {
  if (
    data[p + 8] !== TIMESTAMP ||
    data[p + 7] !== 0 ||
    data[p + 6] !== 0 ||
    data[p + 3] !== 0
  ) {
    return -1;
  }
  const ts = varintAt(data, p + 9);
  if (varintEnd < 0 || ts < MIN_TS || ts >= MAX_TS) return -1;
  const q = varintEnd;
  if (data[q + 8] !== TAB_DATA) return -1;
  for (let i = 4; i < 8; i++) {
    if (data[q + i] !== data[p + i]) return -1;
  }
  return lowIndex(data, q) === lowIndex(data, p) + 1 ? q + 9 : -1;
}

/** A sink-written v1 batch starts at `p`. */
export function startsV1Block(data: Uint8Array, p: number): boolean {
  return v1BlockTabAt(data, p) >= 0;
}

const decoder = new TextDecoder();

/** Tab id of the v1 batch starting at `p`, or null when none starts there. */
export function v1BlockTab(data: Uint8Array, p: number): string | null {
  const at = v1BlockTabAt(data, p);
  if (at < 0) return null;
  const length = varintAt(data, at);
  if (varintEnd < 0 || varintEnd + length > data.length) return null;
  return decoder.decode(data.subarray(varintEnd, varintEnd + length));
}

/**
 * Files without a header (a dom.mobe tail the backend uploaded as the first file)
 * carry no format marker; trackers before v18 only wrote the legacy format.
 */
export function detectProtoFormat(
  data: Uint8Array,
  trackerVersion?: string,
): ProtoFormat {
  const version = headerVersion(data);
  if (version === HEADER_V2) return 2;
  if (version === HEADER_V3) return 3;
  if (version === HEADER_V1) return 1;
  const major = trackerMajor(trackerVersion);
  return major !== null && major < FIRST_V2_TRACKER_MAJOR ? 1 : 3;
}
