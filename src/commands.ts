import { parseArgs } from "node:util";
import { removeProfiles } from "./browser.ts";
import { Connections } from "./connections.ts";
import { type Context, commandLine } from "./context.ts";
import { destination } from "./destination-commands.ts";
import { messagesFor } from "./messages.ts";
import { calendar, key, signin } from "./moodle-commands.ts";
import { Presentation } from "./presentation.ts";
import { removeDatabase } from "./private-file.ts";
import { Problem } from "./problem.ts";
import {
  changeReminderSettings,
  readReminderSettings,
  removeReminderSettings,
} from "./reminder-settings.ts";
import { readLink, readPaths, readSettings, readTimeZone } from "./settings.ts";
import { connectionStatus, explain } from "./status.ts";
import { Store } from "./store.ts";
import { remind, watch } from "./watch.ts";

const COMMANDS: Record<string, (context: Context) => Promise<void>> = {
  calendar,
  signin,
  key,
  status,
  settings,
  destination,
  remind,
  watch,
  signout,
};

/** What users type in a terminal. Returns the exit code. */
export async function runCommand(args: string[]): Promise<number> {
  let messages = messagesFor(process.env.MOODLE_AGENT_LANG, commandLine);
  try {
    const { values, positionals } = parse(args);
    if (values.lang) messages = messagesFor(values.lang, commandLine);
    const [name = "help", ...given] = positionals;
    if (values.help || name === "help") {
      console.info(messages.help);
      return 0;
    }
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    if (!command) throw new Problem("badUsage");
    const paths = readPaths(process.env);
    // `status` reports a wrong link like any other trouble; `signout` works.
    const link =
      name === "signin" || name === "key" ? readLink(process.env) : null;
    await command({
      messages,
      paths,
      connections: new Connections({ link, ...paths }),
      place: values["key-file"] ? "file" : undefined,
      given,
      say: (text) => console.info(text),
    });
    return 0;
  } catch (error) {
    console.error(explain(messages, error));
    return 1;
  }
}

function parse(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        "key-file": { type: "boolean" },
        lang: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch {
    // Its message quotes what was typed, perhaps a secret.
    throw new Problem("badUsage");
  }
}

async function status({ messages, given, say }: Context): Promise<void> {
  if (given.length > 0) throw new Problem("badUsage");
  const settings = readSettings(process.env);
  say(await connectionStatus(new Connections(settings), settings, messages));
}

/** Shows how the user is reminded, after changing it if they ask for it. */
async function settings({ messages, paths, given, say }: Context) {
  const { settingsFile } = paths;
  const [name, ...values] = given;
  const reminders =
    name === undefined
      ? readReminderSettings(settingsFile)
      : changeReminderSettings(settingsFile, settingFrom(name, values));
  const zone = readTimeZone(process.env);
  say(new Presentation(messages, zone, Date.now()).reminders(reminders));
  say(messages.settingsFile(settingsFile));
}

/** What was typed, in the shape of the file, where it will be checked. */
function settingFrom(name: string, values: string[]): object {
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

async function signout(context: Context): Promise<void> {
  const { messages, connections, paths, given, say } = context;
  if (given.length > 0) throw new Problem("badUsage");
  // What cannot be erased must not protect the rest. The link goes first: a
  // reading that starts from now on finds none.
  const [keyProblem] = await Promise.allSettled([connections.vault.erase()]);
  const [dates, profiles, settings] = await Promise.allSettled([
    Store.erase(paths.dataFile),
    removeProfiles(paths.folder),
    removeReminderSettings(paths.settingsFile),
    (async () => removeDatabase(paths.paceFile))(),
  ]);
  for (const result of [keyProblem, dates, profiles, settings]) {
    if (result.status === "rejected") throw result.reason;
  }
  say(messages.signedOut);
  if (keyProblem.status === "fulfilled" && keyProblem.value) {
    say(messages.keyLeft);
  }
  if (profiles.status === "fulfilled" && profiles.value.length > 0) {
    throw new Problem("profileLeft", profiles.value.join(", "));
  }
}
