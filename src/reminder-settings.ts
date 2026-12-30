import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as z from "zod";
import { createPrivately, fileProblem, keepPrivate } from "./private-file.ts";
import { Problem, type ProblemCode } from "./problem.ts";

/** Shown by an agent when the user opens it, instead of being sent. */
export const AGENTS = "agents";
/** Reached through the Internet, once the user has set them up. */
export const SERVICE_NAMES = [
  "discord",
  "mail",
  "slack",
  "telegram",
  "whatsapp",
  "openbot",
] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];
/** Everything the user can choose to be reminded by. */
export const DESTINATION_NAMES = [
  AGENTS,
  "terminal",
  ...SERVICE_NAMES,
] as const;
export type DestinationName = (typeof DESTINATION_NAMES)[number];

/** Local times, like 22:00. */
export interface QuietHours {
  from: string;
  to: string;
}

export interface ReminderSettings {
  /** How long before a deadline, like "7d" or "3h". Longest first. */
  before: string[];
  /** Whether to tell that a date appeared, moved or went away. */
  changes: boolean;
  /** When nothing is sent. Null when there is no such time. */
  quiet: QuietHours | null;
  destinations: DestinationName[];
}

const DEFAULTS: ReminderSettings = {
  before: ["7d", "2d", "3h"],
  changes: true,
  quiet: null,
  destinations: [AGENTS],
};

const UNITS = { d: 86_400_000, h: 3_600_000, m: 60_000 };
/** Moodle exports 60 days at most: nothing further can be known. */
const MAX_DELAY_MS = 60 * UNITS.d;
const MIN_DELAY_MS = 10 * UNITS.m;
const MAX_DELAYS = 10;

/** In milliseconds. Only for what `readReminderSettings` accepted. */
export function delayOf(text: string): number {
  const [, count, unit = ""] = /^(\d{1,5})([dhm])$/.exec(text) ?? [];
  return Number(count) * UNITS[unit as keyof typeof UNITS];
}

const delay = z.string().refine((text) => {
  const length = delayOf(text);
  return length >= MIN_DELAY_MS && length <= MAX_DELAY_MS;
});
const hour = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const SHAPES = {
  before: z
    .array(delay)
    .max(MAX_DELAYS)
    .transform((delays) =>
      [...new Set(delays)].sort((a, b) => delayOf(b) - delayOf(a)),
    ),
  changes: z.boolean(),
  quiet: z
    .strictObject({ from: hour, to: hour })
    .refine(({ from, to }) => from !== to)
    .nullable(),
  destinations: z
    .array(z.enum(DESTINATION_NAMES))
    .transform((names) => [...new Set(names)]),
};
const REFUSALS: Record<keyof ReminderSettings, ProblemCode> = {
  before: "badDelays",
  changes: "badChanges",
  quiet: "badQuietHours",
  destinations: "badDestinations",
};

/** What the user chose, or the usual settings. Never guesses a wrong value. */
export function readReminderSettings(path: string): ReminderSettings {
  let text: string;
  try {
    keepPrivate(path);
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return DEFAULTS;
    throw fileProblem(error, path);
  }
  let content: unknown;
  try {
    // Some editors put this mark at the start of a file.
    content = JSON.parse(text.replace(/^\ufeff/, ""));
  } catch {
    throw new Problem("settingsUnreadable", path);
  }
  const given = z.record(z.string(), z.unknown()).safeParse(content);
  if (!given.success) throw new Problem("settingsUnreadable", path);
  return check(given.data, path);
}

/** Whether this change would be accepted. Writes nothing. */
export function isAccepted(change: object): boolean {
  try {
    check({ ...change }, "");
    return true;
  } catch {
    return false;
  }
}

/** Changes settings. A wrong value is refused, and nothing is written. */
export function changeReminderSettings(
  path: string,
  change: Partial<Record<keyof ReminderSettings, unknown>>,
): ReminderSettings {
  const settings = check({ ...readReminderSettings(path), ...change }, path);
  const draft = `${path}.${process.pid}`;
  try {
    // Renamed once complete: the engine never reads half a file.
    createPrivately(draft, () =>
      writeFileSync(draft, `${JSON.stringify(settings, null, 2)}\n`),
    );
    renameSync(draft, path);
  } catch (error) {
    rmSync(draft, { force: true });
    throw fileProblem(error, path);
  }
  return settings;
}

export async function removeReminderSettings(path: string): Promise<void> {
  try {
    rmSync(path, { force: true });
  } catch (error) {
    throw fileProblem(error, path);
  }
}

function check(given: Record<string, unknown>, path: string): ReminderSettings {
  // A misspelt name must not pass for a setting that is respected.
  if (Object.keys(given).some((name) => !Object.hasOwn(SHAPES, name))) {
    throw new Problem("unknownSetting", path);
  }
  const read = <Name extends keyof ReminderSettings>(name: Name) => {
    if (given[name] === undefined) return DEFAULTS[name];
    const result = SHAPES[name].safeParse(given[name]);
    if (!result.success) throw new Problem(REFUSALS[name]);
    return result.data as ReminderSettings[Name];
  };
  return {
    before: read("before"),
    changes: read("changes"),
    quiet: read("quiet"),
    destinations: read("destinations"),
  };
}
