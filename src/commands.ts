import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { removeProfiles } from "./browser.ts";
import { CalendarLink } from "./calendar-link.ts";
import { Connections, healthy } from "./connections.ts";
import { destinationsFor, serviceNamed } from "./destinations.ts";
import {
  type Refusal,
  type Report,
  remind as sendAll,
  sendInTime,
} from "./engine.ts";
import { parseCalendar } from "./ical.ts";
import { type Messages, messagesFor } from "./messages.ts";
import { checkKey } from "./moodle-key.ts";
import { Presentation } from "./presentation.ts";
import { removeDatabase } from "./private-file.ts";
import { isFinal, isPassing, Problem } from "./problem.ts";
import { askEach, askSecret, untilCancelled } from "./prompt.ts";
import {
  changeReminderSettings,
  type DestinationName,
  readReminderSettings,
  removeReminderSettings,
} from "./reminder-settings.ts";
import type { Service, Values } from "./service.ts";
import {
  type Paths,
  readLink,
  readPaths,
  readSettings,
  readTimeZone,
} from "./settings.ts";
import { signIn } from "./sign-in.ts";
import { MoodleSite } from "./site.ts";
import { connectionStatus, explain, withCalendar } from "./status.ts";
import { Store } from "./store.ts";
import type { KeyPlaceName, Secrets, Vault } from "./vault.ts";

const PASS_EVERY_MIN = 5;

interface Context {
  messages: Messages;
  paths: Paths;
  connections: Connections;
  place: KeyPlaceName | undefined;
  /** What follows the name of the command. */
  given: string[];
  say: (text: string) => void;
}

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

/** The command to copy: it depends on how this program was started. */
export function commandLine(name: string): string {
  return process.env.npm_command === "exec"
    ? `npx moodle-agent-mcp ${name}`
    : `node "${process.argv[1]}" ${name}`;
}

async function calendar(context: Context): Promise<void> {
  const { messages, connections, paths, given, say } = context;
  if (given.length > 0) throw new Problem("secretInArguments");
  let result = "";
  let id = "";
  await keep(context, async (save) => {
    const secret = await askSecret(messages.askCalendar);
    const link = new CalendarLink(secret);
    id = link.id;
    try {
      const read = parseCalendar(
        await link.download(),
        readTimeZone(process.env),
      );
      result = messages.calendarSaved(read.events.length);
    } catch (error) {
      result = messages.savedUnchecked(passing(messages, error));
    }
    await save((secrets) => {
      secrets.calendar = secret;
    });
  });
  if (existsSync(paths.dataFile)) {
    await Store.use(paths.dataFile, (store) => store.forgetFailure(id));
  }
  say(result);
  await sayWhereKeyIs(context, connections.vault);
  if (process.env.MOODLE_AGENT_CALENDAR_URL?.trim()) {
    say(messages.environmentFirst);
  }
}

async function signin(context: Context): Promise<void> {
  const { messages, connections, paths, say } = context;
  const site = await chooseSite(context, "session");
  await keep(context, async (save) => {
    await untilCancelled((signal) =>
      signIn(site, paths.folder, signal, {
        opened: () => say(messages.signInOpens(site.host)),
        accepted: (cookies) => {
          const now = Date.now();
          return save((secrets) => {
            const health = healthy(now);
            const signedIn = { cookies, signedInAt: now, health };
            secrets.session = { site: site.url, ...signedIn };
          });
        },
        slow: () => say(messages.browserSlow),
        left: (profile) => say(messages.browserLeft(profile)),
        older: (profile) => say(messages.olderBrowserLeft(profile)),
      }),
    );
  });
  // The browser can take a while to close, and the user sign out meanwhile.
  const { session } = await connections.vault.read();
  if (session?.site !== site.url) throw new Problem("signedOutMeanwhile");
  say(messages.signedIn);
  await sayWhereKeyIs(context, connections.vault);
}

async function key(context: Context): Promise<void> {
  const { messages, connections, say } = context;
  const site = await chooseSite(context, "key");
  let result = messages.keySaved;
  await keep(context, async (save) => {
    const token = await askSecret(messages.askKey);
    if (!/^[A-Za-z0-9]{16,128}$/.test(token)) throw new Problem("badKey");
    const health = healthy(Date.now());
    const problem = await checkKey(site, token);
    if (problem) {
      result = messages.savedUnchecked(passing(messages, problem));
      health.okAt = null;
      health.problem = { code: problem.code, detail: problem.detail };
    }
    await save((secrets) => {
      secrets.key = { site: site.url, token, health };
    });
  });
  say(result);
  await sayWhereKeyIs(context, connections.vault);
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

/** Sets up a place where reminders are sent, tries it, or removes it. */
async function destination(context: Context): Promise<void> {
  const [action = "", name = "", ...others] = context.given;
  // None of these words looks like a webhook, a token or an address.
  const isPlain = (text: string) => /^[a-z-]{0,20}$/i.test(text);
  if (others.length > 0 || !isPlain(action) || !isPlain(name)) {
    throw new Problem("secretInArguments");
  }
  if (!["add", "test", "remove"].includes(action) || !name) {
    throw new Problem("badUsage");
  }
  if (action === "test" && name === "terminal") return tryOut(context, name);
  const service = serviceNamed(name);
  if (!service) throw new Problem("unknownDestination");
  if (action === "add") return addDestination(context, service);
  if (action === "remove") return removeDestination(context, service);
  return tryOut(context, service.name);
}

async function addDestination(
  context: Context,
  { name, fields }: Service,
): Promise<void> {
  const { messages, connections, paths, say } = context;
  // It may be refused: before asking for anything.
  readReminderSettings(paths.settingsFile);
  say(messages.whatLeaves(name));
  await keep(context, async (save) => {
    const answers = await askEach(
      fields.map(({ name, isShown = false, accept }) => ({
        text: messages.askField(name, isShown),
        isShown,
        accept,
        refusal: new Problem("badField", name),
      })),
      (refusal) => console.error(explain(messages, refusal)),
    );
    const values: Values = {};
    for (const [index, field] of fields.entries()) {
      values[field.name] = answers[index] ?? "";
    }
    await save((secrets) => {
      secrets.destinations = {
        ...secrets.destinations,
        [name]: values as Record<string, string>,
      };
    });
  });
  const { destinations } = readReminderSettings(paths.settingsFile);
  changeReminderSettings(paths.settingsFile, {
    destinations: [...destinations, name],
  });
  if (existsSync(paths.dataFile)) {
    await Store.use(paths.dataFile, ({ deliveries }) =>
      deliveries.forgetFailures(name),
    );
  }
  say(messages.destinationSaved(name));
  await sayWhereKeyIs(context, connections.vault);
}

async function removeDestination(
  { messages, connections: { vault }, paths, say }: Context,
  { name }: Service,
): Promise<void> {
  // First: whatever happens next, nothing leaves any more.
  const { destinations } = readReminderSettings(paths.settingsFile);
  if (destinations.includes(name)) {
    changeReminderSettings(paths.settingsFile, {
      destinations: destinations.filter((other) => other !== name),
    });
  }
  let wasSet = false;
  const hasVault = await vault.update((secrets) => {
    const { [name]: removed, ...others } = secrets.destinations ?? {};
    wasSet = removed !== undefined;
    if (Object.keys(others).length > 0) secrets.destinations = others;
    else delete secrets.destinations;
  });
  if (hasVault) await vault.discardIfEmpty();
  if (existsSync(paths.dataFile)) {
    await Store.use(paths.dataFile, ({ deliveries }) =>
      deliveries.forget(name),
    );
  }
  say(
    wasSet
      ? messages.destinationRemoved(name)
      : messages.destinationAbsent(name),
  );
}

/** Sends an invented reminder, even if this destination is turned off. */
async function tryOut(
  { messages, connections, paths, say }: Context,
  name: DestinationName,
): Promise<void> {
  const { dataFile } = paths;
  const present = new Presentation(
    messages,
    readTimeZone(process.env),
    Date.now(),
  );
  const [target] = destinationsFor([name], connections.vault);
  if (!target) throw new Problem("unknownDestination");
  const inStore = async <T>(use: (store: Store) => T): Promise<T | null> =>
    existsSync(dataFile) ? Store.use(dataFile, use) : null;

  const left = await inStore(({ deliveries }) =>
    deliveries.pauseLeft(name, Date.now()),
  );
  if (left) {
    console.error(messages.leftAlone(name, present.date(Date.now() + left)));
    process.exitCode = 1;
    return;
  }
  try {
    await sendInTime(target, present.sample());
  } catch (error) {
    const { waitMs } = error as Problem;
    if (waitMs > 0) {
      // Even if nothing was ever kept: the next command must know.
      await Store.use(dataFile, ({ deliveries }) =>
        deliveries.pause(name, Date.now(), waitMs),
      );
    }
    throw error;
  }
  await inStore(({ deliveries }) => deliveries.forgetFailures(name));
  if (name !== "terminal") say(messages.testSent(name));
}

async function remind({ messages, given, say }: Context): Promise<void> {
  if (given.length > 0) throw new Problem("badUsage");
  const reports = await untilCancelled((signal) => pass(messages, signal));
  if (reports.length === 0) return say(messages.noSender);
  for (const { name, sent } of reports) {
    if (sent > 0) say(messages.messagesSent(name, sent));
  }
  const waiting = reports.filter(({ held }) => held);
  for (const report of waiting) console.error(whatWaits(report, messages));
  const refusing = reports.filter(({ refused }) => refused.length > 0);
  for (const { name, refused } of refusing) {
    console.error(whatIsRefused(name, refused, messages));
  }
  // What was refused earlier was already told: this pass went well.
  const isAnyNew = reports.some(({ refused }) => refused.some((r) => r.isNew));
  if (waiting.length > 0 || isAnyNew) process.exitCode = 1;
  else if (refusing.length === 0 && reports.every(({ sent }) => sent === 0)) {
    say(messages.nothingToSend);
  }
}

/** Goes on whatever happens: what is wrong now may be over at the next pass. */
async function watch({ messages, given, say }: Context): Promise<void> {
  if (given.length > 0) throw new Problem("badUsage");
  say(messages.watching(PASS_EVERY_MIN));
  await untilCancelled(async (signal) => {
    const troubles = new Troubles(messages);
    while (!signal.aborted) {
      try {
        troubles.look(await pass(messages, signal));
      } catch (error) {
        troubles.stop(explain(messages, error));
      }
      const wait = PASS_EVERY_MIN * 60_000;
      await sleep(wait, null, { signal }).catch(() => {});
    }
  });
  say(messages.watchStopped);
}

/**
 * Reads the calendar if it is time to, then sends what is due. One report for
 * each destination. Settings and connections may have changed since the last
 * time.
 */
async function pass(
  messages: Messages,
  signal: AbortSignal,
): Promise<Report[]> {
  const settings = readSettings(process.env);
  const reminders = readReminderSettings(settings.settingsFile);
  const connections = new Connections(settings);
  const destinations = destinationsFor(
    reminders.destinations,
    connections.vault,
  );
  if (destinations.length === 0) return [];
  return withCalendar(connections, settings, messages, (calendar) =>
    sendAll(calendar, reminders, destinations, { signal }),
  );
}

/**
 * What `watch` has to say of what is wrong: once, not at each pass. A
 * destination only works again once a message has reached it.
 */
class Troubles {
  readonly #messages: Messages;
  /** What keeps every reminder from leaving. */
  #stopped = "";
  /** What was said of each destination that failed. */
  readonly #failing = new Map<string, string>();
  /** The deadlines whose refusal was said, by destination. */
  readonly #refused = new Map<string, Set<string>>();

  constructor(messages: Messages) {
    this.#messages = messages;
  }

  stop(trouble: string): void {
    if (trouble !== this.#stopped) console.error(trouble);
    this.#stopped = trouble;
  }

  look(reports: Report[]): void {
    const { noSender, worksAgain, watchBack, watchResumed } = this.#messages;
    const failing = this.#failing;
    for (const name of failing.keys()) {
      if (!reports.some((report) => report.name === name)) failing.delete(name);
    }
    if (reports.length === 0) {
      this.stop(noSender);
      return;
    }
    const wasStopped = this.#stopped !== "";
    this.#stopped = "";
    for (const report of reports) {
      const { name, sent, held } = report;
      if (held) {
        const isOver = held.nextTry === null;
        const said = `${held.problem?.code} ${held.problem?.detail} ${isOver}`;
        if (wasStopped || said !== failing.get(name)) {
          console.error(whatWaits(report, this.#messages));
        }
        failing.set(name, said);
      } else if (sent > 0 && failing.delete(name)) {
        console.error(worksAgain(name));
      }
      this.#lookAtRefused(report, wasStopped);
    }
    if (wasStopped && failing.size === 0) {
      const isBack = reports.some(({ sent }) => sent > 0);
      const isRefused = reports.some(({ refused }) => refused.length > 0);
      if (isBack) console.error(watchBack);
      else if (!isRefused) console.error(watchResumed);
    }
  }

  #lookAtRefused({ name, refused }: Report, wasStopped: boolean): void {
    const said = this.#refused.get(name);
    const news = refused.filter(
      ({ isNew, notice }) =>
        wasStopped || isNew || !said?.has(notice.event.uid),
    );
    if (news.length > 0) {
      console.error(whatIsRefused(name, news, this.#messages));
    }
    const uids = refused.map(({ notice }) => notice.event.uid);
    this.#refused.set(name, new Set(uids));
  }
}

/** Why something due has not left, and when it can. */
function whatWaits({ name, held }: Report, messages: Messages): string {
  const zone = readTimeZone(process.env);
  const present = new Presentation(messages, zone, Date.now());
  const { problem = null, nextTry = null } = held ?? {};
  const next = nextTry === null ? "" : present.date(nextTry);
  if (!problem) return messages.leftAlone(name, next);
  return [
    messages.notSent(name),
    next ? messages.nextTry(next) : messages.noMoreTries,
    explain(messages, problem),
    // A refusal already says how to correct it.
    ...(next || isFinal(problem) ? [] : [messages.tryAgain(name)]),
  ].join(" ");
}

function whatIsRefused(
  name: string,
  refusals: Refusal[],
  messages: Messages,
): string {
  const zone = readTimeZone(process.env);
  return new Presentation(messages, zone, Date.now()).refused(
    name,
    refusals,
    true,
  );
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

type Change = (secrets: Secrets) => void;

/**
 * Checks that the vault works before asking the user for anything, then lets
 * `obtain` save there what it got. Leaves no empty vault behind if it got
 * nothing.
 */
async function keep(
  { connections: { vault }, place }: Context,
  obtain: (save: (change: Change) => Promise<void>) => Promise<void>,
): Promise<void> {
  const isNew = await vault.prepare(place);
  try {
    await obtain(async (change) => {
      // Another command may have erased the vault meanwhile.
      while (!(await vault.update(change))) await vault.prepare(place);
    });
  } catch (error) {
    // The first trouble is the one to tell; an empty vault does no harm.
    if (isNew) await vault.discardIfEmpty().catch(() => {});
    throw error;
  }
}

async function chooseSite(
  { given, connections }: Context,
  connection: "session" | "key",
): Promise<MoodleSite> {
  if (given.length > 1) throw new Problem("badUsage");
  const [address] = given;
  if (address !== undefined) {
    if (
      /^\w{16,}$/.test(address) ||
      /(token|ticket|sesskey)=|@/.test(address)
    ) {
      throw new Problem("secretInArguments");
    }
    return new MoodleSite(address);
  }
  const secrets = await connections.vault.read();
  const known =
    secrets[connection]?.site ??
    secrets.session?.site ??
    secrets.key?.site ??
    (await calendarSite(connections));
  if (!known) throw new Problem("siteNeeded");
  return new MoodleSite(known);
}

async function calendarSite(connections: Connections): Promise<string | null> {
  try {
    return (await connections.calendarLink()).site;
  } catch (error) {
    if (error instanceof Problem && error.code === "notConfigured") return null;
    throw error;
  }
}

/** Explains a trouble that may pass, and throws any other. */
function passing(messages: Messages, error: unknown): string {
  if (error instanceof Problem && isPassing(error)) {
    return explain(messages, error);
  }
  throw error;
}

async function sayWhereKeyIs(
  { messages, paths, say }: Context,
  vault: Vault,
): Promise<void> {
  if ((await vault.keyPlace()) === "file") {
    say(messages.keptInFile(paths.keyFile));
  }
}
