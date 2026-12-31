import { inflateRawSync } from "node:zlib";

const END = 0x06054b50;
const ENTRY = 0x02014b50;
const LOCAL = 0x04034b50;
/** A comment of up to 64 kB can follow the end record. */
const END_ZONE = 22 + 0xffff;
const ENCRYPTED = 1;
const STORED = 0;
const DEFLATED = 8;

/** The archive, or one of the files asked for, needs a password. */
export class ZipLocked extends Error {}

/** Its files hold more, once opened, than what was allowed. */
export class ZipTooHeavy extends Error {}

/**
 * The files of a ZIP archive, opened one by one. `budget` is how many bytes
 * they can fill once opened, all together: a small archive can hold far more.
 */
export class Zip {
  readonly #data: Buffer;
  readonly #entries = new Map<string, Buffer>();
  #budget: number;

  constructor(data: Buffer, budget: number) {
    this.#data = data;
    this.#budget = budget;
    const from = Math.max(0, data.length - END_ZONE);
    let end = data.length - 22;
    while (end >= from && data.readUInt32LE(end) !== END) end -= 1;
    if (end < from) throw new Error("not a ZIP archive");
    const count = data.readUInt16LE(end + 10);
    let at = data.readUInt32LE(end + 16);
    for (let index = 0; index < count; index += 1) {
      if (data.readUInt32LE(at) !== ENTRY) throw new Error("damaged ZIP");
      const name = at + 46;
      const nameEnd = name + data.readUInt16LE(at + 28);
      const next =
        nameEnd + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
      this.#entries.set(
        data.toString("utf8", name, nameEnd),
        data.subarray(at, name),
      );
      at = next;
    }
  }

  /** Null when there is no such file in it. */
  read(name: string): Buffer | null {
    const entry = this.#entries.get(name);
    if (!entry) return null;
    if (entry.readUInt16LE(8) & ENCRYPTED) throw new ZipLocked();
    const at = entry.readUInt32LE(42);
    if (this.#data.readUInt32LE(at) !== LOCAL) throw new Error("damaged ZIP");
    const start =
      at +
      30 +
      this.#data.readUInt16LE(at + 26) +
      this.#data.readUInt16LE(at + 28);
    const packed = this.#data.subarray(start, start + entry.readUInt32LE(20));
    const content = this.#unpack(packed, entry.readUInt16LE(10));
    this.#budget -= content.length;
    return content;
  }

  #unpack(packed: Buffer, method: number): Buffer {
    if (method !== STORED && method !== DEFLATED) {
      throw new Error("unknown compression");
    }
    if (packed.length > this.#budget) throw new ZipTooHeavy();
    if (method === STORED) return packed;
    try {
      // Stops as soon as there is more than that.
      const maxOutputLength = Math.max(1, this.#budget);
      return inflateRawSync(packed, { maxOutputLength });
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      throw code === "ERR_BUFFER_TOO_LARGE" ? new ZipTooHeavy() : error;
    }
  }
}
