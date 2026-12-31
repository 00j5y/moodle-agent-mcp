import { isAtWork, turnOn } from "./autostart.ts";
import { AGENT_NAMES, agentNamed, connectAgent } from "./connect.ts";
import { Connections } from "./connections.ts";
import { type Context, sayIfInCache } from "./context.ts";
import { addDestination, tryOut } from "./destination-commands.ts";
import { hasServices, serviceNamed } from "./destinations.ts";
import { calendar, key, signin } from "./moodle-commands.ts";
import { Problem } from "./problem.ts";
import { agrees, Interview, type Question } from "./prompt.ts";
import {
  changeReminderSettings,
  isAccepted,
  readReminderSettings,
  SERVICE_NAMES,
} from "./reminder-settings.ts";
import { isUtcByDefault, readSettings } from "./settings.ts";
import { describe, settingFrom } from "./settings-command.ts";
import { MoodleSite } from "./site.ts";
import { connectionStatus, explain } from "./status.ts";

/** The export page of Moodle, where the user copies the link. */
const EXPORT = "/calendar/export.php";

/**
 * Asks for everything in order. Each step saves what it got, whole, and shows
 * the next time what is already there: it can be stopped and started again.
 */
export async function setup(context: Context): Promise<void> {
  const { messages, given, say } = context;
  if (given.length > 0) throw new Problem("badUsage");
  const interview = new Interview();
  const guide = new Guide({ ...context, ask: interview }, interview);
  try {
    say(messages.setupStarts);
    if (isUtcByDefault(process.env)) say(messages.utcZone);
    await guide.calendar();
    await guide.connection();
    await guide.reminders();
    await guide.destinations();
    await guide.agents();
    await guide.autostart();
    const settings = readSettings(process.env);
    const connections = new Connections(settings);
    say(await connectionStatus(connections, settings, messages));
    say(messages.setupDone);
  } catch (error) {
    const isStopped = error instanceof Problem && error.code === "cancelled";
    throw isStopped ? new Problem("setupStopped") : error;
  } finally {
    interview.close();
  }
}

class Guide {
  readonly #context: Context;
  readonly #interview: Interview;

  constructor(context: Context, interview: Interview) {
    this.#context = context;
    this.#interview = interview;
  }

  async calendar(): Promise<void> {
    const { messages, connections, say } = this.#context;
    const known = await connections.vault.read();
    if (known.calendar !== undefined) {
      const { site } = await connections.calendarLink();
      const { url } = new MoodleSite(site);
      if (await this.#agrees(messages.askKeepCalendar(url), true)) return;
    } else if (known.session) {
      return say(messages.datesFromSession);
    }
    await this.#prepareVault();
    const site = await this.#ask(messages.askSite, "badSite", (address) => {
      try {
        return new MoodleSite(address).url;
      } catch {
        return null;
      }
    });
    say(messages.howToExport(site + EXPORT));
    await this.#insist(() => calendar(this.#context));
  }

  async connection(): Promise<void> {
    const { messages, connections, say } = this.#context;
    const { session, key: known } = await connections.vault.read();
    if (session) say(messages.alreadySaved(messages.moodleSession));
    if (known) say(messages.alreadySaved(messages.moodleKey));
    await this.#insist(async () => {
      const choice = await this.#ask(
        messages.askConnection,
        "badAnswer",
        (answer) => (/^[123]?$/.test(answer) ? answer : null),
      );
      if (choice === "1") await signin(this.#context);
      if (choice === "2") await key(this.#context);
    });
  }

  async reminders(): Promise<void> {
    const { messages, paths, say } = this.#context;
    const { settingsFile } = paths;
    say(describe(readReminderSettings(settingsFile), messages));
    if (await this.#agrees(messages.askKeepReminders, true)) return;
    const setting = async (question: string, name: "before" | "quiet") => {
      const refusal = name === "before" ? "badDelays" : "badQuietHours";
      let change = {};
      await this.#ask(question, refusal, (answer) => {
        try {
          change = settingFrom(name, answer.split(/[\s,]+/));
        } catch {
          return null;
        }
        return isAccepted(change) ? answer : null;
      });
      return change;
    };
    // Written together, once all is answered.
    const chosen = {
      ...(await setting(messages.askBefore, "before")),
      changes: await this.#agrees(messages.askChanges, true),
      ...(await setting(messages.askQuiet, "quiet")),
    };
    say(describe(changeReminderSettings(settingsFile, chosen), messages));
  }

  async destinations(): Promise<void> {
    const { messages, paths } = this.#context;
    for (;;) {
      const { destinations } = readReminderSettings(paths.settingsFile);
      const known = destinations.filter((name) => serviceNamed(name));
      const name = await this.#ask(
        messages.askDestination(SERVICE_NAMES.join(", "), known.join(", ")),
        "unknownDestination",
        (answer) => {
          const name = answer.toLowerCase();
          return name === "" || serviceNamed(name) ? name : null;
        },
      );
      const service = serviceNamed(name);
      if (!service) return;
      await addDestination(this.#context, service);
      if (await this.#agrees(messages.askTest, true)) {
        await this.#goOn(() => tryOut(this.#context, service.name));
      }
    }
  }

  async agents(): Promise<void> {
    const { messages } = this.#context;
    for (;;) {
      const name = await this.#ask(
        messages.askAgent(AGENT_NAMES.join(", ")),
        "unknownAgent",
        (answer) => (answer === "" ? "" : agentNamed(answer)),
      );
      const agent = agentNamed(name);
      if (!agent) return;
      await this.#goOn(() => connectAgent(this.#context, agent));
    }
  }

  async autostart(): Promise<void> {
    const { messages, paths, say } = this.#context;
    const { destinations } = readReminderSettings(paths.settingsFile);
    if (!hasServices(destinations)) return;
    if (isAtWork(paths)) return say(messages.autostartRuns);
    sayIfInCache(this.#context);
    if (!(await this.#agrees(messages.askAutostart, true))) return;
    await this.#goOn(() => turnOn(this.#context));
  }

  /** Tells what went wrong: the other steps do not need this one. */
  async #goOn(run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (error) {
      if ((error as Partial<Problem>).code === "cancelled") throw error;
      console.error(explain(this.#context.messages, error));
    }
  }

  /**
   * A computer without a keychain is told so first, then can use a file: never
   * without a clear yes.
   */
  async #prepareVault(): Promise<void> {
    const { messages, connections, place } = this.#context;
    const { vault } = connections;
    try {
      if (await vault.prepare(place)) await vault.discardIfEmpty();
    } catch (error) {
      const isMissing =
        error instanceof Problem && error.code === "keychainMissing";
      if (!isMissing || place) throw error;
      console.error(explain(messages, error));
      if (!(await this.#agrees(messages.askKeyFile, false))) {
        throw new Problem("cancelled");
      }
      this.#context.place = "file";
    }
  }

  /** Again after a refusal, as long as the user has something to change. */
  async #insist(run: () => Promise<void>): Promise<void> {
    for (;;) {
      const { answers } = this.#interview;
      try {
        return await run();
      } catch (error) {
        const { code } = error as Partial<Problem>;
        if (code === "cancelled" || answers === this.#interview.answers) {
          throw error;
        }
        console.error(explain(this.#context.messages, error));
      }
    }
  }

  #agrees(question: string, usual: boolean): Promise<boolean> {
    return agrees(this.#interview, question, usual, (problem) =>
      console.error(explain(this.#context.messages, problem)),
    );
  }

  async #ask(
    text: string,
    refusal: Problem["code"],
    accept: Question["accept"],
  ): Promise<string> {
    const [answer = ""] = await this.#interview.each(
      [{ text, isShown: true, accept, refusal: new Problem(refusal) }],
      (problem) => console.error(explain(this.#context.messages, problem)),
    );
    return answer;
  }
}
