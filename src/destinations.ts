import { asText, type Message } from "./reminder-message.ts";
import { AGENTS, type DestinationName } from "./reminder-settings.ts";

/** Where reminders are sent. */
export interface Destination {
  name: string;
  /** How long to wait between two messages. */
  pauseMs?: number;
  /** Whether it takes a message of this length. Any, when absent. */
  fits?(message: Message): boolean;
  /**
   * Resolves once the message has left, and not before. Throws a `Problem`
   * otherwise. Must stop when `signal` says so.
   */
  send(message: Message, signal: AbortSignal): Promise<void>;
}

/** To try reminders out: they appear where the command was started. */
const terminal: Destination = {
  name: "terminal",
  send: (message) =>
    new Promise((resolve, reject) => {
      const { stdout } = process;
      // Without this, a closed terminal would stop the whole program.
      const ignore = () => {};
      stdout.once("error", ignore);
      stdout.write(`${asText(message)}\n\n`, (error) => {
        if (error) return reject(error);
        stdout.off("error", ignore);
        resolve();
      });
    }),
};

const DESTINATIONS: Partial<Record<DestinationName, Destination>> = {
  terminal,
};

export function destinationsFor(names: DestinationName[]): Destination[] {
  return names
    .filter((name) => name !== AGENTS)
    .flatMap((name) => DESTINATIONS[name] ?? []);
}
