import { parseArgs } from "node:util";
import { autostart, turnOff } from "./autostart.ts";
import { removeProfiles } from "./browser.ts";
import { connect, removals } from "./connect.ts";
import { Connections } from "./connections.ts";
import { type Context, commandLine } from "./context.ts";
import { destination } from "./destination-commands.ts";
import { messagesFor } from "./messages.ts";
import { calendar, key, signin } from "./moodle-commands.ts";
import { removeDatabase } from "./private-file.ts";
import { Problem } from "./problem.ts";
import { alone } from "./prompt.ts";
import { removeReminderSettings } from "./reminder-settings.ts";
import { readLink, readPaths, readSettings } from "./settings.ts";
import { settings } from "./settings-command.ts";
import { setup } from "./setup.ts";
import { connectionStatus, explain } from "./status.ts";
import { Store } from "./store.ts";
import { remind, watch } from "./watch.ts";

const COMMANDS: Record<string, (context: Context) => Promise<void>> = {
  setup,
  calendar,
  signin,
  key,
  status,
  settings,
  destination,
  remind,
  watch,
  autostart,
  connect,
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
    const sends = values["print-session"] === true;
    const receives = values["from-stdin"] === true;
    if ((sends || receives) && (name !== "signin" || (sends && receives))) {
      throw new Problem("badUsage");
    }
    const paths = readPaths(process.env);
    // `status` reports a wrong link like any other trouble; `signout` works.
    const link =
      name === "signin" || name === "key" ? readLink(process.env) : null;
    await command({
      messages,
      paths,
      connections: new Connections({ link, ...paths }),
      place: values["key-file"] ? "file" : undefined,
      session: sends ? "print" : receives ? "receive" : undefined,
      given,
      ask: alone,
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
        "print-session": { type: "boolean" },
        "from-stdin": { type: "boolean" },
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

async function signout(context: Context): Promise<void> {
  const { messages, connections, paths, given, say } = context;
  if (given.length > 0) throw new Problem("badUsage");
  // What cannot be erased must not protect the rest. What runs by itself goes
  // first, then the link: a reading that starts from now on finds none.
  const [startup] = await Promise.allSettled([turnOff(context)]);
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
  say(messages.agentsLeft(removals()));
  if (keyProblem.status === "fulfilled" && keyProblem.value) {
    say(messages.keyLeft);
  }
  if (startup.status === "rejected") throw startup.reason;
  if (startup.value === "other") say(messages.autostartNotOurs);
  if (startup.value === "unsure") throw new Problem("autostartUnsure");
  if (profiles.status === "fulfilled" && profiles.value.length > 0) {
    throw new Problem("profileLeft", profiles.value.join(", "));
  }
}
