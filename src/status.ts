import { existsSync } from "node:fs";
import { isRunning, readAutostart, readLastPass } from "./autostart-files.ts";
import type { Connections } from "./connections.ts";
import type { DateSource } from "./date-source.ts";
import { hasServices } from "./destinations.ts";
import { setAside } from "./engine.ts";
import type { Messages } from "./messages.ts";
import { Presentation } from "./presentation.ts";
import { Problem } from "./problem.ts";
import { updateCalendar } from "./reading.ts";
import { AGENTS, readReminderSettings } from "./reminder-settings.ts";
import type { Settings } from "./settings.ts";
import { type Owner, systemStartup } from "./startup.ts";
import { type CalendarState, Store } from "./store.ts";
import type { TimeZone } from "./timezone.ts";

export interface Calendar {
  store: Store;
  state: CalendarState;
  id: string;
  link: DateSource;
  dropsFutureDates: boolean;
  zone: TimeZone;
  now: number;
  present: Presentation;
}

/** Gives `use` an up-to-date calendar, or throws the reason why it cannot. */
export async function withCalendar<T>(
  connections: Connections,
  { zone, dataFile }: Settings,
  messages: Messages,
  use: (calendar: Calendar) => T | Promise<T>,
  clock: () => number = Date.now,
): Promise<T> {
  const link = await connections.calendarLink();
  const isCurrent = () =>
    connections.calendarLink().then(
      ({ id }) => id === link.id,
      (error) => {
        if (isNotSet(error)) return false;
        throw error;
      },
    );
  return Store.use(dataFile, async (store) => {
    const state = await updateCalendar(store, link, zone, clock, isCurrent);
    const { id, dropsFutureDates } = link;
    const now = clock();
    const present = new Presentation(messages, zone, now, link);
    if (state.readAt === null) {
      if (state.running) throw present.notReadYet(state);
      throw state.problem ?? new Problem("unexpected");
    }
    return use({
      store,
      state,
      id,
      link,
      dropsFutureDates,
      zone,
      now,
      present,
    });
  });
}

/** One connection that fails does not hide the others. */
export async function connectionStatus(
  connections: Connections,
  settings: Settings,
  messages: Messages,
): Promise<string> {
  const present = new Presentation(messages, settings.zone, Date.now());
  const startup = autostartStatus(settings, messages, present);
  const calendar = await withCalendar(
    connections,
    settings,
    messages,
    (calendar) => {
      const { store, state, id, present } = calendar;
      return [
        ...(calendar.link.isSession ? [messages.datesFromSession] : []),
        present.status(state, store.events(id), settings.dataFile),
        ...reminderStatus(calendar, settings, messages),
      ].join("\n");
    },
  ).catch((error) => {
    const text = explain(messages, error);
    return isNotSet(error) ? text : messages.calendarFailing(text);
  });
  // After the calendar, whose reading may find the session over.
  const others = connections.check().then(
    ({ session, key }) => {
      if (!session && !key) return [];
      return [present.session(session), present.key(key)];
    },
    (error) => [messages.vaultFailing(explain(messages, error))],
  );
  return [calendar, ...(await others), ...(await startup)].join("\n");
}

/**
 * What sends reminders without a terminal: whether it runs, since when, and
 * whether the system starts it again.
 */
async function autostartStatus(
  settings: Settings,
  messages: Messages,
  present: Presentation,
): Promise<string[]> {
  const { autostartFile: file, settingsFile } = settings;
  try {
    const known = readAutostart(file);
    if (!known) {
      const { destinations } = readReminderSettings(settingsFile);
      if (!hasServices(destinations)) return [];
    }
    const owner = await systemStartup(settings).owner();
    if (!known && owner === "none") return [messages.autostartIsOff];
    // Our file is gone, or was emptied by a stop that did not end.
    if (known ? !known.id : owner === "ours") {
      return [messages.autostartHalfOff];
    }
    const paths = known ? [known.node, known.program] : [];
    const gone = paths.find((path) => !existsSync(path));
    const last = known && readLastPass(file);
    const { code, detail } = last?.problem ?? {};
    const state = isRunning(file)
      ? [messages.autostartRuns, ...again(owner, messages)]
      : owner === "ours"
        ? [messages.autostartStopped]
        : [messages.autostartIdle, ...again(owner, messages)];
    return [
      [
        ...(gone === undefined ? state : [messages.autostartGone(gone)]),
        ...(last ? [messages.autostartLast(present.date(last.endedAt))] : []),
        ...(code ? [explain(messages, new Problem(code, detail))] : []),
      ].join(" "),
    ];
  } catch (error) {
    return [messages.autostartUnknown(explain(messages, error))];
  }
}

/** Why it may not start at the next login. */
function again(owner: Owner | null, messages: Messages): string[] {
  if (owner === "ours") return [];
  if (owner === "other") return [messages.autostartElsewhere];
  return [owner ? messages.autostartForgotten : messages.autostartSilent];
}

function reminderStatus(
  calendar: Calendar,
  { settingsFile }: Settings,
  messages: Messages,
): string[] {
  const { store, id, present, now } = calendar;
  try {
    const reminders = readReminderSettings(settingsFile);
    const states = reminders.destinations
      .filter((name) => name !== AGENTS)
      .flatMap((name) => {
        const refused = setAside(calendar, reminders, name, now);
        return [
          present.destination(name, store.deliveries.state(name)),
          ...present.refused(name, refused, false),
        ];
      });
    const done = store.deliveries.done(id).size;
    return [
      present.reminders(reminders),
      ...states,
      ...(done > 0 ? [messages.doneCount(done)] : []),
    ];
  } catch (error) {
    return [messages.remindersFailing(explain(messages, error))];
  }
}

function isNotSet(error: unknown): boolean {
  const { code } = error as Partial<Problem>;
  return code === "notConfigured" || code === "calendarNotSet";
}

/** Never the message of an unknown error: it could quote anything. */
export function explain(messages: Messages, error: unknown): string {
  const { code, detail } =
    error instanceof Problem ? error : new Problem("unexpected");
  return messages.problems[code](detail);
}
