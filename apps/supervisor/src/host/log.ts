import { closeSync, openSync, renameSync, writeSync } from "node:fs";

const maxSegmentBytes = 1024 * 1024;
const redacted = Buffer.from("[redacted]");

export class RotatingLog {
  private fd: number | undefined;
  private size = 0;
  private tail: Buffer | undefined;

  constructor(
    private readonly path: string,
    private readonly secret: Buffer,
  ) {
    this.fd = openSync(path, "wx", 0o600);
  }

  write(chunk: Buffer): void {
    if (!this.secret.length) {
      this.append(chunk, 0, chunk.length);
      return;
    }
    if (this.tail) {
      chunk = Buffer.concat([this.tail, chunk]);
      this.tail = undefined;
    }
    let start = 0;
    for (
      let match = chunk.indexOf(this.secret);
      match !== -1;
      match = chunk.indexOf(this.secret, start)
    ) {
      this.append(chunk, start, match);
      this.append(redacted, 0, redacted.length);
      start = match + this.secret.length;
    }
    // Hold only a suffix that could complete a token across the next pipe chunk.
    let end = chunk.length;
    const first = this.secret[0]!;
    const suffixStart = Math.max(start, end - this.secret.length + 1);
    for (
      let at = chunk.indexOf(first, suffixStart);
      at !== -1;
      at = chunk.indexOf(first, at + 1)
    ) {
      let length = 1;
      while (at + length < end && chunk[at + length] === this.secret[length])
        length++;
      if (at + length === end) {
        this.tail = Buffer.from(chunk.subarray(at));
        end = at;
        break;
      }
    }
    this.append(chunk, start, end);
  }

  private append(buffer: Buffer, start: number, end: number): void {
    while (start < end && this.fd !== undefined) {
      if (this.size === maxSegmentBytes) {
        closeSync(this.fd);
        this.fd = undefined;
        renameSync(this.path, `${this.path}.1`);
        this.fd = openSync(this.path, "wx", 0o600);
        this.size = 0;
      }
      const count = writeSync(
        this.fd,
        buffer,
        start,
        Math.min(end - start, maxSegmentBytes - this.size),
      );
      this.size += count;
      start += count;
    }
  }

  close(): void {
    try {
      if (this.tail) this.append(this.tail, 0, this.tail.length);
    } finally {
      if (this.fd !== undefined) {
        closeSync(this.fd);
        this.fd = undefined;
      }
    }
  }
}
