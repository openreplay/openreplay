const decoder = new TextDecoder();
// Below this length a JS loop beats the TextDecoder call overhead for ASCII (tag and attribute names);
// longer concatenations become V8 cons-strings that cost memory and later flattening
const ASCII_FAST_PATH_MAX = 12;
// Values are written below 2^53 (8 bytes). Longer varints are corrupt, and from ~147 bytes
// on the multiplier overflows to Infinity, turning the value and then the pointer into NaN.
const MAX_VARINT_BYTES = 10;

export default class PrimitiveReader {
  /** pointer for curent position in the buffer */
  protected p: number = 0;

  constructor(protected buf: Uint8Array = new Uint8Array(0)) {}

  /** Keeps only the unread tail plus the new data, so parsed files don't stay in memory. */
  append(buf: Uint8Array): void {
    const consumed = Math.min(this.p, this.buf.length);
    if (consumed === this.buf.length) {
      this.buf = buf;
    } else {
      const rest = this.buf.length - consumed;
      const newBuf = new Uint8Array(rest + buf.length);
      newBuf.set(this.buf.subarray(consumed));
      newBuf.set(buf, rest);
      this.buf = newBuf;
    }
    this.p -= consumed;
  }

  /** Drops the buffer once everything in it was read (the last file would stay in memory otherwise). */
  releaseConsumed(): void {
    if (this.p >= this.buf.length) {
      this.buf = new Uint8Array(0);
      this.p = 0;
    }
  }

  /** Runs `test` on the buffer at the read position, without copying. */
  lookahead(test: (buf: Uint8Array, p: number) => boolean): boolean {
    return test(this.buf, this.p);
  }

  get position(): number {
    return this.p;
  }

  get nextByte(): number {
    return this.buf[this.p];
  }

  /** Moves to the first place after `from` where `test` passes; stays put when there is none. */
  seek(from: number, test: (buf: Uint8Array, p: number) => boolean): boolean {
    for (let i = from + 1; i < this.buf.length; i++) {
      if (test(this.buf, i)) {
        this.p = i;
        return true;
      }
    }
    return false;
  }

  /** Hands the unread bytes over (to a reader of another format) and empties the buffer. */
  takeRest(): Uint8Array {
    const rest = this.buf.subarray(this.p);
    this.buf = new Uint8Array(0);
    this.p = 0;
    return rest;
  }

  hasNextByte(): boolean {
    return this.p < this.buf.length;
  }

  hasReadAll(): boolean {
    return this.p === this.buf.length;
  }

  getBufferSize() {
    return this.buf.length;
  }

  readUint8(): number | null {
    if (this.p >= this.buf.length) return null;
    return this.buf[this.p++];
  }

  readUint(): number | null {
    let { p } = this;
    const limit = p + MAX_VARINT_BYTES;
    let r = 0;
    let s = 1;
    let b;
    do {
      if (p >= this.buf.length || p >= limit) {
        return null;
      }
      b = this.buf[p++];
      r += (b & 0x7f) * s;
      s *= 128;
    } while (b >= 0x80);
    this.p = p;
    return r;
  }

  readCustomIndex(input: Uint8Array) {
    let p = 0;
    let r = 0;
    let s = 1;
    let b;
    do {
      if (p > 8) {
        return null;
      }
      b = input[p++];
      r += (b & 0x7f) * s;
      s *= 128;
    } while (b >= 0x80);
    return r;
  }

  readInt(): number | null {
    let u = this.readUint();
    if (u === null) {
      return u;
    }
    if (u % 2) {
      u = (u + 1) / -2;
    } else {
      u /= 2;
    }
    return u;
  }

  readString(custom?: number): string | null {
    const l = custom ?? this.readUint();
    if (l === null || this.p + l > this.buf.length) {
      return null;
    }
    const start = this.p;
    const end = (this.p += l);
    if (l <= ASCII_FAST_PATH_MAX) {
      let s = '';
      for (let i = start; i < end; i++) {
        const c = this.buf[i];
        if (c > 0x7f) {
          return decoder.decode(this.buf.subarray(start, end));
        }
        s += String.fromCharCode(c);
      }
      return s;
    }
    return decoder.decode(this.buf.subarray(start, end));
  }

  // Unchecked reads, for a body already known to be in the buffer. Past the end they return
  // garbage and leave `p` beyond `buf.length`, which the caller checks once per message.
  protected uintU(): number {
    let { p } = this;
    const limit = p + MAX_VARINT_BYTES;
    let r = 0;
    let s = 1;
    let b;
    do {
      b = this.buf[p++];
      r += (b & 0x7f) * s;
      s *= 128;
    } while (b >= 0x80 && p < limit);
    // overlong: leave the pointer past the data so the caller rejects the message
    this.p = b >= 0x80 ? this.buf.length + 1 : p;
    return r;
  }

  protected intU(): number {
    const u = this.uintU();
    return u % 2 ? (u + 1) / -2 : u / 2;
  }

  protected stringU(): string {
    const l = this.uintU();
    const start = this.p;
    const end = (this.p += l);
    if (end > this.buf.length) return '';
    if (l <= ASCII_FAST_PATH_MAX) {
      let s = '';
      for (let i = start; i < end; i++) {
        const c = this.buf[i];
        if (c > 0x7f) {
          return decoder.decode(this.buf.subarray(start, end));
        }
        s += String.fromCharCode(c);
      }
      return s;
    }
    return decoder.decode(this.buf.subarray(start, end));
  }

  protected booleanU(): boolean {
    return !!this.buf[this.p++];
  }

  readBoolean(): boolean | null {
    if (this.p >= this.buf.length) {
      return null;
    }
    return !!this.buf[this.p++];
  }

  readSize = (): number | null => {
    if (this.p + 3 > this.buf.length) return null;
    let size = 0;
    for (let i = 0; i < 3; i++) {
      size += this.buf[this.p + i] << (i * 8);
    }
    this.p += 3;
    return size;
  }

  skip(n: number) {
    this.p += n;
  }
}
