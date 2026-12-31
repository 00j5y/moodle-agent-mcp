import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Autostart,
  isRunning,
  type LastPass,
  readAutostart,
  readLastPass,
  removeAutostart,
  takeSwitch,
  takeTurn,
  writeAutostart,
  writeLastPass,
} from "./autostart-files.ts";
import { type Context, commandLine, sayIfInCache } from "./context.ts";
import { hasServices } from "./destinations.ts";
import { Keeper } from "./keeping.ts";
import { nodePath, settingsToGive } from "./launch.ts";
import { messagesFor } from "./messages.ts";
import { Presentation } from "./presentation.ts";
import { readText } from "./private-file.ts";
import { Problem } from "./problem.ts";
import { untilCancelled } from "./prompt.ts";
import { readReminderSettings } from "./reminder-settings.ts";
import { type Paths, readTimeZone } from "./settings.ts";
import { type Startup, systemStartup } from "./startup.ts";
import { explain } from "./status.ts";
import { PASS_EVERY_MIN, pass } from "./watch.ts";

/** Asking for a locked keychain opens a window: not at each pass. */
const LOCKED_EVERY_MIN = 60;
/** How soon the program that runs sees that it must stop. */
const LOOK_EVERY_MS = 2_000;
/** The first pass reads the calendar, and may wait for a slow service. */
const START_MS = 90_000;
const STOP_MS = 45_000;
/** A stop that lasts more than this waits for a reminder that is leaving. */
const QUICK_STOP_MS = 1_000;

/** The folders of the system, that say where our files are. */
const FOLDERS = ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA"];

/** Sends reminders without a terminal left open, from login to logout. */
export async function autostart(context: Context): Promise<void> {
  const { messages, given, say } = context;
  const [action, file, ...others] = given;
  // These two are for the system, not for the user.
  if (action === "start" && file && others.length === 0) return start(file);
  if (action === "run" && file && others.length === 0) return run(file);
  if (file !== undefined) throw new Problem("badUsage");
  if (action === "on") return turnOn(context);
  if (action !== "off") throw new Problem("badUsage");
  const stop = await turnOff(context);
  if (stop === "unsure") throw new Problem("autostartUnsure");
  if (stop === "other") return say(messages.autostartNotOurs);
  say(stop === "done" ? messages.autostartOff : messages.autostartWasOff);
}

/** Whether this copy of the program is already at work. */
export function isAtWork({ autostartFile }: Paths): boolean {
  const known = readAutostart(autostartFile);
  return known?.program === process.argv[1] && isRunning(autostartFile);
}

export async function turnOn(context: Context): Promise<void> {
  const { messages, paths, connections, say } = context;
  const { calendar, session } = await connections.vault.read();
  // Without a link, the session gives the dates.
  if (calendar === undefined && !session) throw new Problem("calendarNotSet");
  if (!hasServices(readReminderSettings(paths.settingsFile).destinations))
    throw new Problem("nothingToStart");
  sayIfInCache(context);
  const free = takeSwitch(paths.autostartFile);
  if (!free) throw new Problem("autostartBusy");
  try {
    say(messages.autostartStarts);
    const { endedAt, problem } = await startAnew(context);
    const zone = readTimeZone(process.env);
    const present = new Presentation(messages, zone, Date.now());
    say(messages.autostartOn(present.date(endedAt)));
    if (problem) {
      const { code, detail } = problem;
      console.error(explain(messages, new Problem(code, detail)));
    }
  } finally {
    free();
  }
}

/** Gives its first pass. Leaves nothing behind when there is none. */
async function startAnew(context: Context): Promise<LastPass> {
  const { messages, paths } = context;
  const startup = systemStartup(paths);
  // The one of an older Node.js, or of another copy of this program: ours takes
  // its place, since there is only one. A system that does not answer says so
  // below.
  await turnOff(context, startup, true);
  const file = paths.autostartFile;
  const autostart = describeThis(messages.locale.startsWith("fr"));
  try {
    return await untilCancelled(async (signal) => {
      writeAutostart(file, autostart);
      const { node, program } = autostart;
      await startup.install({ node, program, file });
      return firstPass(file, autostart.id, signal);
    });
  } catch (error) {
    // The first trouble is the one to tell.
    await turnOff(context, startup).catch(() => {});
    throw error;
  }
}

function describeThis(isFrench: boolean): Autostart {
  const folders = FOLDERS.map((name) => [name, process.env[name]]);
  return {
    id: randomUUID(),
    node: nodePath(),
    program: process.argv[1] ?? "",
    env: {
      ...Object.fromEntries(folders.filter(([, folder]) => folder)),
      ...settingsToGive(isFrench),
    },
  };
}

async function firstPass(
  file: string,
  id: string,
  signal: AbortSignal,
): Promise<LastPass> {
  const deadline = Date.now() + START_MS;
  for (;;) {
    const last = readLastPass(file);
    if (last?.id === id) return last;
    if (signal.aborted) throw new Problem("cancelled");
    if (Date.now() > deadline) throw new Problem("autostartFailed");
    await sleep(200, null, { signal }).catch(() => {});
  }
}

/**
 * Other when the system starts the reminders of another installation: they are
 * left as they are. Unsure when it does not say whether it still starts ours.
 */
export type Stop = "done" | "none" | "other" | "unsure";

export async function turnOff(
  { messages, paths, say }: Pick<Context, "messages" | "paths" | "say">,
  startup: Startup = systemStartup(paths),
  takesPlace = false,
): Promise<Stop> {
  const file = paths.autostartFile;
  const wasOn = readText(file) !== null;
  if (wasOn) {
    // From here on, what runs stops by itself, and nothing can start again,
    // even if the system refuses the rest.
    const { node = "", program = "" } = readAutostart(file) ?? {};
    writeAutostart(file, { id: "", node, program, env: {} });
  }
  // The system itself can take seconds to say that it has nothing of ours.
  const isToStop = wasOn || mayRun(file);
  const slow = setTimeout(() => {
    if (isToStop) say(messages.autostartEnds);
  }, QUICK_STOP_MS);
  try {
    // Our file proves nothing: it may have been deleted by hand, or another
    // installation may have taken our place since.
    const owner = takesPlace ? "ours" : await startup.owner();
    const hasAnswered =
      owner === "ours" ? await startup.uninstall() : owner !== null;
    const deadline = Date.now() + STOP_MS;
    while (isRunning(file)) {
      if (Date.now() > deadline) throw new Problem("storeBusy", file);
      await sleep(200);
    }
    startup.forget();
    removeAutostart(file);
    if (!hasAnswered) return "unsure";
    if (owner === "other") return "other";
    return wasOn || owner === "ours" ? "done" : "none";
  } finally {
    clearTimeout(slow);
  }
}

/** This file goes once all is stopped: beyond use, it still tells that one ran. */
function mayRun(file: string): boolean {
  try {
    return isRunning(file);
  } catch {
    // The system has to know first: the trouble is told after.
    return true;
  }
}

/** Windows shows a window for a program of the terminal: this one has none. */
async function start(file: string): Promise<void> {
  const args = [process.argv[1] ?? "", "autostart", "run", file];
  const options = { detached: true, windowsHide: true } as const;
  const child = spawn(process.execPath, args, { ...options, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
}

/** What the system starts. Ends when it is turned off, or on again. */
async function run(file: string): Promise<void> {
  const text = readText(file);
  const autostart = readAutostart(file);
  if (!autostart?.id) return;
  Object.assign(process.env, autostart.env);
  const messages = messagesFor(process.env.MOODLE_AGENT_LANG, commandLine);
  const turn = takeTurn(file);
  if (!turn) return;
  const changed = new AbortController();
  const isOver = () => {
    try {
      return readText(file) !== text;
    } catch {
      // Too many open files, for example: seen the next time.
      return false;
    }
  };
  const look = setInterval(() => {
    if (isOver()) changed.abort();
  }, LOOK_EVERY_MS);
  try {
    await untilCancelled(async (stopped) => {
      const signal = AbortSignal.any([stopped, changed.signal]);
      let refusals = 0;
      const keeper = new Keeper();
      for (;;) {
        const problem = await troubleOf(() =>
          pass(messages, signal, (name) => name !== "terminal"),
        );
        if (signal.aborted) return;
        const { code = null, detail = "" } = problem ?? {};
        writeLastPass(file, {
          id: autostart.id,
          endedAt: Date.now(),
          problem: code && { code, detail },
        });
        // This program was updated: the system starts the new one.
        if (code === "storeTooNew") throw problem;
        refusals = code === "keychainRefused" ? refusals + 1 : 0;
        const minutes = refusals > 1 ? LOCKED_EVERY_MIN : PASS_EVERY_MIN;
        // A locked keychain is left alone until the next pass.
        if (minutes === LOCKED_EVERY_MIN) {
          await sleep(minutes * 60_000, null, { signal }).catch(() => {});
        } else {
          await keeper.wait(minutes * 60_000, signal);
        }
        if (signal.aborted) return;
      }
    });
  } finally {
    clearInterval(look);
    turn.close();
  }
}

/** What is wrong now may be over at the next pass. */
async function troubleOf(run: () => Promise<unknown>): Promise<Problem | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return error instanceof Problem ? error : new Problem("unexpected");
  }
}
