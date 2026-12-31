/**
 * Answers kept for a while, never on the disk, so that a question asked again
 * does not read Moodle again. Two that come together share one reading.
 */
export class Memory {
  readonly #maxEntries: number;
  readonly #lastsMs: number;
  /** The least used first. */
  readonly #entries = new Map<string, { at: number; answer: unknown }>();

  constructor(maxEntries: number, lastsMs: number) {
    this.#maxEntries = maxEntries;
    this.#lastsMs = lastsMs;
  }

  get<T>(name: string, read: () => Promise<T>): Promise<T> {
    const known = this.peek<T>(name);
    if (known) return known;
    const answer = read();
    const entry = { at: performance.now(), answer };
    this.#entries.set(name, entry);
    const [oldest] = this.#entries.keys();
    if (this.#entries.size > this.#maxEntries && oldest !== undefined) {
      this.#entries.delete(oldest);
    }
    // A failure is not an answer to keep.
    answer.catch(() => {
      if (this.#entries.get(name) === entry) this.#entries.delete(name);
    });
    return answer;
  }

  /** What is already known, without asking. */
  peek<T>(name: string): Promise<T> | undefined {
    const limit = performance.now() - this.#lastsMs;
    for (const [known, { at }] of this.#entries) {
      if (at < limit) this.#entries.delete(known);
    }
    const entry = this.#entries.get(name);
    if (!entry) return undefined;
    this.#entries.delete(name);
    this.#entries.set(name, entry);
    return entry.answer as Promise<T>;
  }
}
