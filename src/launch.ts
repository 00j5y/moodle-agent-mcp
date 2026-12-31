import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/** What another program runs to start this one, now and later. */
export interface Launch {
  command: string;
  args: string[];
  /** Our settings that it has to give, as it may have none of ours. */
  env: Record<string, string>;
}

/** None of them holds a secret, unlike the calendar link. */
const SETTINGS = [
  "MOODLE_AGENT_LANG",
  "MOODLE_AGENT_TIMEZONE",
  "TZ",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
];

export function settingsToGive(
  isFrench: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const known = SETTINGS.map((name) => [name, env[name]?.trim() ?? ""]);
  return {
    ...Object.fromEntries(known.filter(([, value]) => value)),
    ...(isFrench && { MOODLE_AGENT_LANG: "fr" }),
  };
}

/**
 * How an agent starts our server: this very program, even when npx runs it. A
 * package name would start whatever npm has under it, without a question, and
 * ours is not published: anyone could take it.
 */
export function launch(isFrench: boolean): Launch {
  return {
    command: nodePath(),
    args: [process.argv[1] ?? ""],
    env: settingsToGive(isFrench),
  };
}

/** Where npx puts what it runs, until npm empties it. */
export function isInCache(program = process.argv[1] ?? ""): boolean {
  return /[\\/]_npx[\\/]/.test(program);
}

/**
 * The path that still works once Node.js is updated, when there is one: that of
 * Homebrew or of a Linux distribution is a link to the current version.
 */
export function nodePath(): string {
  const { execPath } = process;
  const found = findProgram("node");
  return found && realpathSync(found) === realpathSync(execPath)
    ? found
    : execPath;
}

/**
 * Where a program is, like a terminal finds it, but never in the current
 * folder. On Windows, a script does not count: it needs a shell.
 */
export function findProgram(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const file = process.platform === "win32" ? `${name}.exe` : name;
  for (const folder of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    const path = join(folder, file);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // Not there.
    }
  }
  return null;
}

/**
 * To copy in a terminal of this system: there, it reads as `words` again. On
 * Windows, that is PowerShell: no quotes are safe both there and in cmd.
 */
export function asTyped(
  words: string[],
  platform: NodeJS.Platform = process.platform,
): string {
  return words
    .map((word) => {
      // PowerShell takes a bare `--` or `,` for itself, and a curly quote for a
      // straight one.
      if (platform === "win32") {
        return /^(?!--$)[\w+=:./\\-]+$/.test(word)
          ? word
          : `'${word.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
      }
      return /^[\w@%+=:,./-]+$/.test(word)
        ? word
        : `'${word.replaceAll("'", "'\\''")}'`;
    })
    .join(" ");
}
