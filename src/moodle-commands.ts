import { existsSync } from "node:fs";
import { CalendarLink } from "./calendar-link.ts";
import { type Connections, healthy } from "./connections.ts";
import { type Context, keep, sayWhereKeyIs } from "./context.ts";
import { parseCalendar } from "./ical.ts";
import type { Messages } from "./messages.ts";
import { checkKey } from "./moodle-key.ts";
import { isPassing, Problem } from "./problem.ts";
import { untilCancelled } from "./prompt.ts";
import { readTimeZone } from "./settings.ts";
import { signIn } from "./sign-in.ts";
import { MoodleSite } from "./site.ts";
import { explain } from "./status.ts";
import { Store } from "./store.ts";

export async function calendar(context: Context): Promise<void> {
  const { messages, connections, paths, given, ask, say } = context;
  if (given.length > 0) throw new Problem("secretInArguments");
  let result = "";
  let id = "";
  await keep(context, async (save) => {
    const secret = await ask.secret(messages.askCalendar);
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

export async function signin(context: Context): Promise<void> {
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
  const { session } = await connections.vault.readAgain().catch((error) => {
    throw new Problem("savedNotChecked", explain(messages, error));
  });
  if (session?.site !== site.url) throw new Problem("signedOutMeanwhile");
  say(messages.signedIn);
  await sayWhereKeyIs(context, connections.vault);
}

export async function key(context: Context): Promise<void> {
  const { messages, connections, ask, say } = context;
  const site = await chooseSite(context, "key");
  let result = messages.keySaved;
  await keep(context, async (save) => {
    const token = await ask.secret(messages.askKey);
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
