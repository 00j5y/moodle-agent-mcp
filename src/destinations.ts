import { discord } from "./discord.ts";
import { mail } from "./mail.ts";
import { openbot } from "./openbot.ts";
import { asText, type Message } from "./reminder-message.ts";
import {
  AGENTS,
  type DestinationName,
  SERVICE_NAMES,
  type ServiceName,
} from "./reminder-settings.ts";
import { checked, type Service } from "./service.ts";
import { slack } from "./slack.ts";
import { telegram } from "./telegram.ts";
import type { Vault } from "./vault.ts";
import { whatsapp } from "./whatsapp.ts";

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

const SERVICES: Record<ServiceName, Service> = {
  discord,
  mail,
  slack,
  telegram,
  whatsapp,
  openbot,
};

/** Null when there is none of this name. */
export function serviceNamed(name: string): Service | null {
  return SERVICE_NAMES.some((known) => known === name)
    ? SERVICES[name as ServiceName]
    : null;
}

/** Whether reminders have somewhere to go without an agent or a terminal. */
export function hasServices(names: DestinationName[]): boolean {
  return names.some((name) => serviceNamed(name));
}

/** What gives access to a service is only read when something leaves. */
export function destinationsFor(
  names: DestinationName[],
  vault: Pick<Vault, "read">,
): Destination[] {
  return names
    .filter((name) => name !== AGENTS)
    .map((name) => (name === "terminal" ? terminal : over(name, vault)));
}

function over(name: ServiceName, vault: Pick<Vault, "read">): Destination {
  const service = SERVICES[name];
  const { pauseMs, fits = () => true } = service;
  return {
    name,
    pauseMs,
    fits,
    async send(message, signal) {
      const { destinations } = await vault.read();
      const values = checked(service, destinations?.[name]);
      await service.send(values, message, signal);
    },
  };
}
