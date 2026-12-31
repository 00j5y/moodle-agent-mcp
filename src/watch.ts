import { Connections } from "./connections.ts";
import type { Context } from "./context.ts";
import { tellCut } from "./cut-notice.ts";
import { destinationsFor } from "./destinations.ts";
import { type Refusal, type Report, remind as sendAll } from "./engine.ts";
import { Keeper } from "./keeping.ts";
import type { Messages } from "./messages.ts";
import { Presentation } from "./presentation.ts";
import { isFinal, Problem } from "./problem.ts";
import { untilCancelled } from "./prompt.ts";
import {
  type DestinationName,
  readReminderSettings,
} from "./reminder-settings.ts";
import { isUtcByDefault, readSettings, readTimeZone } from "./settings.ts";
import { explain, withCalendar } from "./status.ts";

export const PASS_EVERY_MIN = 5;

export async function remind({ messages, given, say }: Context): Promise<void> {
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
export async function watch({ messages, given, say }: Context): Promise<void> {
  if (given.length > 0) throw new Problem("badUsage");
  say(messages.watching(PASS_EVERY_MIN));
  if (isUtcByDefault(process.env)) say(messages.utcZone);
  await untilCancelled(async (signal) => {
    const troubles = new Troubles(messages);
    const keeper = new Keeper();
    while (!signal.aborted) {
      try {
        troubles.look(await pass(messages, signal));
      } catch (error) {
        troubles.stop(explain(messages, error));
      }
      await keeper.wait(PASS_EVERY_MIN * 60_000, signal);
    }
  });
  say(messages.watchStopped);
}

/**
 * Reads the calendar if it is time to, then sends what is due. One report for
 * each destination. Settings and connections may have changed since the last
 * time.
 */
export async function pass(
  messages: Messages,
  signal: AbortSignal,
  isWanted: (name: DestinationName) => boolean = () => true,
): Promise<Report[]> {
  const settings = readSettings(process.env);
  const reminders = readReminderSettings(settings.settingsFile);
  const connections = new Connections(settings);
  const destinations = destinationsFor(
    reminders.destinations.filter(isWanted),
    connections.vault,
  );
  if (destinations.length === 0) return [];
  // What fails here is told by the reading, or tried again later.
  await connections.keepSession().catch(() => {});
  const when = { quiet: reminders.quiet, zone: settings.zone };
  // After the reading, which may be what finds the session over.
  const tell = () => tellCut(connections, destinations, messages, when, signal);
  let reports: Report[];
  try {
    reports = await withCalendar(connections, settings, messages, (calendar) =>
      sendAll(calendar, reminders, destinations, { signal }),
    );
  } catch (error) {
    // The first trouble is the one to tell.
    await tell().catch(() => {});
    throw error;
  }
  await tell();
  return reports;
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
  const present = new Presentation(messages, zone, Date.now());
  return present.refused(name, refusals, true).join("\n");
}
