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
    return new TextDecoder("windows-1252").decode(data);
  }
}
