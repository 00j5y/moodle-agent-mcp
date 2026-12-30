import type { Context } from "./context.ts";
import type { Messages } from "./messages.ts";
import { Presentation } from "./presentation.ts";
import { Problem } from "./problem.ts";
import {
  changeReminderSettings,
  type ReminderSettings,
  readReminderSettings,
} from "./reminder-settings.ts";
import { readTimeZone } from "./settings.ts";

/** Shows how the user is reminded, after changing it if they ask for it. */
export async function settings({ messages, paths, given, say }: Context) {
  const { settingsFile } = paths;
  const [name, ...values] = given;
  const reminders =
    name === undefined
      ? readReminderSettings(settingsFile)
      : changeReminderSettings(settingsFile, settingFrom(name, values));
  say(describe(reminders, messages));
  say(messages.settingsFile(settingsFile));
}

/** How the user is reminded, in words. */
export function describe(
  reminders: ReminderSettings,
  messages: Messages,
): string {
  const zone = readTimeZone(process.env);
  return new Presentation(messages, zone, Date.now()).reminders(reminders);
}

/** What was typed, in the shape of the file, where it will be checked. */
export function settingFrom(name: string, values: string[]): object {
  const isOff = values.length === 1 && values[0] === "off";
  if (values.length === 0) throw new Problem("badUsage");
  switch (name) {
    case "before":
      // In French, days are "jours".
      return { before: isOff ? [] : values.map((v) => v.replace(/j$/, "d")) };
    case "changes":
      return { changes: isOff ? false : values.join(" ") === "on" || values };
    case "quiet": {
      const [from, to] = values.map((time) => time.padStart(5, "0"));
      if (!isOff && values.length !== 2) throw new Problem("badQuietHours");
      return { quiet: isOff ? null : { from, to } };
    }
    case "destinations":
      return { destinations: isOff ? [] : values };
    default:
      throw new Problem("badUsage");
  }
}
