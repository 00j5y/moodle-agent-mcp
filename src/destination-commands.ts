import { existsSync } from "node:fs";
import { type Context, keep, sayWhereKeyIs } from "./context.ts";
import { destinationsFor, serviceNamed } from "./destinations.ts";
import { sendInTime } from "./engine.ts";
import { Presentation } from "./presentation.ts";
import { Problem } from "./problem.ts";
import { askEach } from "./prompt.ts";
import {
  changeReminderSettings,
  type DestinationName,
  readReminderSettings,
} from "./reminder-settings.ts";
import type { Service, Values } from "./service.ts";
import { readTimeZone } from "./settings.ts";
import { explain } from "./status.ts";
import { Store } from "./store.ts";

/** Sets up a place where reminders are sent, tries it, or removes it. */
export async function destination(context: Context): Promise<void> {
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

export async function addDestination(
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
export async function tryOut(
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
