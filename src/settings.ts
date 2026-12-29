import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { CalendarLink } from "./calendar-link.ts";
import { Problem } from "./problem.ts";
import { TimeZone } from "./timezone.ts";

export interface Settings {
  link: CalendarLink;
  zone: TimeZone;
  dataFile: string;
}

export function readSettings(env: NodeJS.ProcessEnv): Settings {
  const link = env.MOODLE_AGENT_CALENDAR_URL?.trim();
  if (!link) throw new Problem("notConfigured");
  return {
    link: new CalendarLink(link),
    zone: readTimeZone(env.MOODLE_AGENT_TIMEZONE?.trim()),
    dataFile: join(dataFolder(env), "moodle-agent-mcp", "calendar.db"),
  };
}

function readTimeZone(name: string | undefined): TimeZone {
  try {
    return new TimeZone(
      name || Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
  } catch {
    throw new Problem("badTimezone");
  }
}

/** Where each system keeps the data of the user's applications. */
function dataFolder(env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") {
    return env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support");
  }
  const folder = env.XDG_DATA_HOME ?? "";
  return isAbsolute(folder) ? folder : join(homedir(), ".local", "share");
}
