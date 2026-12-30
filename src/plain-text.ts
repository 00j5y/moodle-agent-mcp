/** Beyond this, the rest of a document is left out. */
export const MAX_LENGTH = 2_000_000;

/** Text being written line by line, whatever the document it comes from. */
export class PlainText {
  readonly #lines: string[] = [];
  #line = "";
  #length = 0;

  get isFull(): boolean {
    return this.#length + this.#line.length > MAX_LENGTH;
  }

  add(text: string): void {
    if (!this.isFull) this.#line += text;
  }

  /** For text where spaces and line ends are all the same. */
  addWords(text: string): void {
    const words = text.replace(/\s+/g, " ");
    const isApart = (this.#line.at(-1) ?? " ") === " ";
    this.add(isApart ? words.trimStart() : words);
  }

  /** Between the cells of a table. */
  startCell(): void {
    if (this.isFull) return;
    if (this.#line.trim()) this.#line = `${this.#line.trimEnd()} | `;
  }

  endLine(): void {
    const line = this.#line.trimEnd();
    this.#line = "";
    if (line.trim()) this.#push(line);
  }

  /** Ends the line, and leaves an empty one before what follows. */
  endParagraph(): void {
    this.endLine();
    if (this.#lines.at(-1)) this.#push("");
  }

  toString(): string {
    this.endLine();
    return this.#lines.join("\n").trimEnd();
  }

  #push(line: string): void {
    this.#lines.push(line);
    this.#length += line.length + 1;
  }
}

/** Files do not say how they are encoded: old ones come from Windows. */
export function decode(data: Uint8Array): string {
  const [first, second] = data;
  if (first === 0xff && second === 0xfe) {
    return new TextDecoder("utf-16le").decode(data);
  }
  if (first === 0xfe && second === 0xff) {
    return new TextDecoder("utf-16be").decode(data);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return fromWindows(data);
  }
}

/** The characters from 0x80 to 0x9f. The five missing ones mean nothing. */
const WINDOWS_ONLY = "€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ";

/** `TextDecoder` loses these characters on some versions of Node 22. */
function fromWindows(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.length)
    .toString("latin1")
    .replace(
      /[\x80-\x9f]/g,
      (character) => WINDOWS_ONLY[character.charCodeAt(0) - 0x80] ?? "",
    );
}
