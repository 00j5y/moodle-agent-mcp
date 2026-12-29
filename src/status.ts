import type { Connections } from "./connections.ts";
import type { Messages } from "./messages.ts";
import { Presentation } from "./presentation.ts";
import { Problem } from "./problem.ts";
import { updateCalendar } from "./reading.ts";
import type { Settings } from "./settings.ts";
import { type CalendarState, Store } from "./store.ts";

export interface Calendar {
  store: Store;
  state: CalendarState;
  id: string;
  now: number;
  present: Presentation;
}

/** Gives `use` an up-to-date calendar, or throws the reason why it cannot. */
export async function withCalendar(
  connections: Connections,
  { zone, dataFile }: Settings,
  messages: Messages,
  use: (calendar: Calendar) => string,
): Promise<string> {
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
    const state = await updateCalendar(store, link, zone, Date.now, isCurrent);
    if (state.readAt === null) throw state.problem ?? new Problem("unexpected");
    const now = Date.now();
    const present = new Presentation(messages, zone, now);
    return use({ store, state, id: link.id, now, present });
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
    ({ store, state, id, present }) =>
      present.status(state, store.events(id), settings.dataFile),
  ).catch((error) => {
    const text = explain(messages, error);
    return isNotSet(error) ? text : messages.calendarFailing(text);
  });
  return [calendar, ...(await others)].join("\n");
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
