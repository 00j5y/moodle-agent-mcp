import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { CalendarLink } from "./calendar-link.ts";
import { Problem } from "./problem.ts";
import { TimeZone } from "./timezone.ts";

/** Everything the connector writes is there. */
export interface Paths {
  folder: string;
  dataFile: string;
  vaultFile: string;
  /** When Moodle can be asked again. */
  paceFile: string;
  /** Only exists when the user asked for it, and never next to the vault. */
  keyFile: string;
  /** How the user wants to be reminded. Holds no secret. */
  settingsFile: string;
  /** Only exists while reminders start with the session of the user. */
  autostartFile: string;
}

export interface Settings extends Paths {
  /** Null when the environment does not give one: the vault may have it. */
  link: CalendarLink | null;
  zone: TimeZone;
}

export function readSettings(env: NodeJS.ProcessEnv): Settings {
  return { link: readLink(env), zone: readTimeZone(env), ...readPaths(env) };
}

export function readLink(env: NodeJS.ProcessEnv): CalendarLink | null {
  const link = env.MOODLE_AGENT_CALENDAR_URL?.trim();
  return link ? new CalendarLink(link) : null;
}

export function readTimeZone(env: NodeJS.ProcessEnv): TimeZone {
  const name = env.MOODLE_AGENT_TIMEZONE?.trim();
  try {
    return new TimeZone(
      name || Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
  } catch {
    throw new Problem("badTimezone");
  }
}

/** Nothing says where the user lives: a server often runs in UTC. */
export function isUtcByDefault(env: NodeJS.ProcessEnv): boolean {
  if (env.MOODLE_AGENT_TIMEZONE?.trim()) return false;
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  return ["UTC", "Etc/UTC", "Etc/Unknown"].includes(timeZone);
}

export function readPaths(env: NodeJS.ProcessEnv): Paths {
  const folder = join(dataFolder(env), "moodle-agent-mcp");
  const settings = join(configFolder(env), "moodle-agent-mcp");
  return {
    folder,
    dataFile: join(folder, "calendar.db"),
    vaultFile: join(folder, "vault.db"),
    paceFile: join(folder, "requests.db"),
    keyFile: join(settings, "vault.key"),
    settingsFile: join(settings, "settings.json"),
    autostartFile: join(folder, "autostart.json"),
  };
}

/** For the programs we start: without the settings that are only for us. */
export function environmentForOthers(): NodeJS.ProcessEnv {
  const others = Object.entries(process.env).filter(
    ([name]) => !name.toUpperCase().startsWith("MOODLE_AGENT_"),
  );
  return Object.fromEntries(others);
}

/**
 * The one of the environment we are given, like the other folders: a test has
 * its own, and must never write in the one of whoever runs it.
 */
export function homeFolder({ HOME, USERPROFILE }: NodeJS.ProcessEnv): string {
  const home = (process.platform === "win32" ? USERPROFILE : HOME) ?? "";
  // Anywhere else, the vault would land in the current folder, with its key.
  return isAbsolute(home) ? home : userInfo().homedir;
}

/** Where each system keeps the data of the user's applications. */
function dataFolder(env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") {
    return env.LOCALAPPDATA || join(homeFolder(env), "AppData", "Local");
  }
  if (process.platform === "darwin") {
    return join(homeFolder(env), "Library", "Application Support");
  }
  const folder = env.XDG_DATA_HOME ?? "";
  return isAbsolute(folder) ? folder : join(homeFolder(env), ".local", "share");
}

/** Where each system keeps settings. On macOS, a hidden folder of the user. */
export function configFolder(env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") {
    return env.APPDATA || join(homeFolder(env), "AppData", "Roaming");
  }
  const folder = env.XDG_CONFIG_HOME ?? "";
  return isAbsolute(folder) ? folder : join(homeFolder(env), ".config");
}
