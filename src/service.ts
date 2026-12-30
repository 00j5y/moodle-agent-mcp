import { Problem } from "./problem.ts";
import type { Message } from "./reminder-message.ts";
import type { ServiceName } from "./reminder-settings.ts";

/** What the user gives to set up a service. All of it goes in the vault. */
export const FIELD_NAMES = [
  "discordWebhook",
  "mailServer",
  "mailFrom",
  "mailUser",
  "mailPassword",
  "mailTo",
  "slackWebhook",
  "telegramToken",
  "telegramChat",
  "whatsappToken",
  "whatsappSender",
  "whatsappRecipient",
  "whatsappTemplate",
  "whatsappLanguage",
  "openbotWebhook",
  "openbotSecret",
] as const;
export type FieldName = (typeof FIELD_NAMES)[number];
export type Values = Partial<Record<FieldName, string>>;

export interface Field {
  name: FieldName;
  /** Whether others may see it on the screen while it is typed. */
  isShown?: boolean;
  /** Puts it in the form that is kept. Null when it cannot be right. */
  accept(text: string): string | null;
}

/** A place on the Internet where reminders can be sent. */
export interface Service {
  name: ServiceName;
  /** In the order they are asked for. */
  fields: Field[];
  /** Between two messages. */
  pauseMs: number;
  fits?(message: Message): boolean;
  /** Resolves once the service has accepted the message. */
  send(values: Values, message: Message, signal: AbortSignal): Promise<void>;
}

export function matching(form: RegExp): Field["accept"] {
  return (text) => (form.test(text) ? text : null);
}

/** What was kept, checked again: it decides where the message goes. */
export function checked(service: Service, kept: Values | undefined): Values {
  const values: Values = {};
  for (const { name, accept } of service.fields) {
    const value = kept && accept(kept[name] ?? "");
    if (typeof value !== "string") {
      throw new Problem("destinationNotSet", service.name);
    }
    values[name] = value;
  }
  return values;
}
