import type { Destination } from "../src/destinations.ts";
import { Problem } from "../src/problem.ts";
import type { Message } from "../src/reminder-message.ts";

/** A service that refuses some titles, whatever comes with them. */
export class Picky implements Destination {
  readonly name = "picky";
  pauseMs = 0;
  refuses: (title: string) => boolean;
  /** What happens each time, before the message is looked at. */
  act: (titles: string[]) => Promise<void> | void = () => {};
  /** Each try, and whether the message was accepted. */
  readonly #tries: { titles: string[]; isAccepted: boolean; at: number }[] = [];

  constructor(refuses: (title: string) => boolean) {
    this.refuses = refuses;
  }

  async send({ items }: Message): Promise<void> {
    const titles = items.map(({ title }) => title);
    await this.act(titles);
    const isAccepted = !titles.some(this.refuses);
    this.#tries.push({ titles, isAccepted, at: performance.now() });
    if (!isAccepted) throw new Problem("messageRefused", "discord 400");
  }

  /** What happened since the last time. */
  take() {
    const tries = this.#tries.splice(0);
    const accepted = tries.filter(({ isAccepted }) => isAccepted);
    return {
      tries: tries.map(({ titles }) => titles),
      times: tries.map(({ at }) => at),
      accepted: accepted.flatMap(({ titles }) => titles),
    };
  }
}
