import { existsSync } from "node:fs";
import { isRunning, readAutostart, readLastPass } from "./autostart-files.ts";
import type { CalendarLink } from "./calendar-link.ts";
import type { Connections } from "./connections.ts";
import { hasServices } from "./destinations.ts";
import { setAside } from "./engine.ts";
import type { Messages } from "./messages.ts";
import { Presentation } from "./presentation.ts";
import { Problem } from "./problem.ts";
import { updateCalendar } from "./reading.ts";
import { AGENTS, readReminderSettings } from "./reminder-settings.ts";
import type { Settings } from "./settings.ts";
import { type CalendarState, Store } from "./store.ts";
import type { TimeZone } from "./timezone.ts";

export interface Calendar {
  store: Store;
  state: CalendarState;
  id: string;
  link: CalendarLink;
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
    if (state.readAt === null) throw state.problem ?? new Problem("unexpected");
    const { id, dropsFutureDates } = link;
    const now = clock();
    const present = new Presentation(messages, zone, now, link);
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
  const others = connections.check().then(
    ({ session, key }) => {
      if (!session && !key) return [];
      return [present.session(session), present.key(key)];
    },
    (error) => [messages.vaultFailing(explain(messages, error))],
  );
  const calendar = await withCalendar(
    connections,
    settings,
    messages,
    (calendar) => {
      const { store, state, id, present } = calendar;
      return [
        present.status(state, store.events(id), settings.dataFile),
        ...reminderStatus(calendar, settings, messages),
      ].join("\n");
    },
  ).catch((error) => {
    const text = explain(messages, error);
    return isNotSet(error) ? text : messages.calendarFailing(text);
  });
  return [
    calendar,
    ...(await others),
    ...autostartStatus(settings, messages, present),
  ].join("\n");
}

/** What sends reminders without a terminal: whether it runs, and since when. */
function autostartStatus(
  { autostartFile: file, settingsFile }: Settings,
  messages: Messages,
  present: Presentation,
): string[] {
  try {
    const known = readAutostart(file);
    if (!known) {
      const { destinations } = readReminderSettings(settingsFile);
      return hasServices(destinations) ? [messages.autostartIsOff] : [];
    }
    if (!known.id) return [messages.autostartHalfOff];
    const gone = [known.node, known.program].find((path) => !existsSync(path));
    const last = readLastPass(file);
    const { code, detail } = last?.problem ?? {};
    const state = isRunning(file)
      ? messages.autostartRuns
      : messages.autostartStopped;
    return [
      [
        gone === undefined ? state : messages.autostartGone(gone),
        ...(last ? [messages.autostartLast(present.date(last.endedAt))] : []),
        ...(code ? [explain(messages, new Problem(code, detail))] : []),
      ].join(" "),
    ];
  } catch (error) {
    return [messages.autostartUnknown(explain(messages, error))];
  }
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
          ...(refused.length > 0
            ? [present.refused(name, refused, false)]
            : []),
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
