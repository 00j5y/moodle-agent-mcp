import assert from "node:assert/strict";
import { subscribe } from "node:diagnostics_channel";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CLOSINGS, type Closing, type Round } from "../src/browser.ts";
import { Home } from "./agent.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import {
  active,
  endAll,
  type Running,
  running,
  secondsSince,
  untilOver,
  windowTitles,
  withCleanup,
} from "./system.ts";

export const PASSWORD = "correct horse battery staple é&+";
const isWindows = process.platform === "win32";

/**
 * A trial that waits for ever must still fail with its name. Each use of the
 * keychain of Windows takes seconds. On a slow Mac, a trial has taken 45 s: what
 * waits 30 s for the window, then 30 s for its end, must say it first.
 */
const LIMITS_MS: { [platform: string]: number } = {
  win32: 110_000,
  darwin: 90_000,
};
export const LIMIT_MS = LIMITS_MS[process.platform] ?? 45_000;
/**
 * On a slow Mac, the last trials of a file start late: they must fail with their
 * name before `limit.ts` stops the whole file, after 180 s.
 */
const limitNow = () =>
  process.platform === "darwin"
    ? Math.min(LIMIT_MS, Math.max(165_000 - performance.now(), 10_000))
    : LIMIT_MS;
/** A browser that has asked for nothing by then is in trouble. */
const SILENCE_MS = 20_000;

/**
 * On Windows, the key of the vault would go to the real folder of the user:
 * the keychain, where each trial has its own, is used instead.
 */
export const KEY_PLACE = isWindows ? [] : ["--key-file"];

/** A Moodle and a computer of their own, so that tests can run together. */
export async function trial(
  t: TestContext,
  run: (moodle: FakeMoodle, home: Home) => Promise<void>,
): Promise<void> {
  const moodle = await startFakeMoodle();
  moodle.credentials.password = PASSWORD;
  moodle.signInByItself = true;
  const home = new Home();
  home.env = reporting(home, home.env);
  const started = Date.now();
  const steps = new Map<string, number>();
  histories.set(home, steps);
  const report = async () => {
    const seconds = secondsSince(started);
    // Looking at the programs takes time.
    const goneAt = steps.get(GONE);
    const gone = goneAt ? `gone for ${secondsSince(goneAt)}` : "not seen to go";
    const now = await situation(moodle, home, started);
    t.diagnostic(
      `${t.name}, ${seconds}: the browser itself was ${gone}; ${now}`,
    );
  };
  const over = new AbortController();
  const { signal } = over;
  // A failure of these two is that of the trial, or comes after it.
  const limitMs = limitNow();
  const limit = sleep(limitMs, null, { signal }).then(() => {
    throw new Error(`not over after ${Math.round(limitMs / 1000)} s`);
  });
  sleep(SILENCE_MS, null, { signal })
    .then(() => (moodle.requests.length === 0 ? report() : undefined))
    .catch(() => {});
  await withCleanup(
    async () => {
      try {
        await Promise.race([run(moodle, home), limit]);
        await browserGone(home, 5_000);
        assert.deepEqual(profileFolders(home), [], "no profile came back");
      } catch (error) {
        await report().catch(() => {});
        throw error;
      } finally {
        over.abort();
        for (const closing of closingsOf(home)) t.diagnostic(shown(closing));
        // Of a success too: it tells how far from its limits it was.
        const times = [...steps]
          .sort(([, one], [, other]) => one - other)
          .map(([step, at]) => `${step} at ${timeBetween(started, at)}`);
        if (times.length > 0) t.diagnostic(`steps: ${times.join(", ")}`);
      }
    },
    [
      () => endAll(basename(home.folder), moodle.url),
      // Each trial has its own entry in the keychain.
      () => isWindows && home.file("vault.db") && home.run(["signout"]),
      () => moodle.close(),
      () => home.remove(),
      () => rmSync(closingsFile(home), { force: true }),
    ],
    (text) => t.diagnostic(text),
  );
}

/**
 * The same, with commands that see the desktop of the user: a browser needs
 * more from its system than they do.
 */
export function onDesktop(
  t: TestContext,
  run: (moodle: FakeMoodle, home: Home) => Promise<void>,
): Promise<void> {
  return trial(t, async (moodle, home) => {
    home.env = reporting(home, desktop(home));
    await run(moodle, home);
  });
}

/**
 * The environment of the user, with their folders replaced. Not USERPROFILE on
 * Windows: without the real one, Chrome opens an empty window and never answers
 * what drives it. Our data only needs LOCALAPPDATA there. On Linux, the
 * temporary files of the browser are searched too: elsewhere, the path would be
 * too long.
 */
export function desktop(
  home: Home,
  platform: NodeJS.Platform = process.platform,
  own: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const folders = Object.entries(home.env).filter(([name]) =>
    platform === "win32" ? name === "LOCALAPPDATA" : name !== "PATH",
  );
  const { MOODLE_AGENT_BROWSER } = own;
  return replaceIn(own, {
    ...Object.fromEntries(folders),
    ...(platform === "linux" && { TMPDIR: home.folder }),
    ...(MOODLE_AGENT_BROWSER && { MOODLE_AGENT_BROWSER }),
  });
}

/**
 * The environment of a command typed in a terminal, for those that look at the
 * programs. With the few variables of an agent, that has taken up to a minute
 * on Windows: why is not proven. All our data still goes to the folder of the
 * trial, the file of the key included.
 */
export function terminal(
  { env }: Home,
  platform: NodeJS.Platform = process.platform,
  own: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return env;
  const { LOCALAPPDATA, APPDATA } = env;
  return replaceIn(own, { LOCALAPPDATA, APPDATA });
}

/**
 * The environment of whoever runs the tests, with others in place of theirs.
 * Without our settings: theirs would have the tests read their real calendar.
 * Windows makes no difference between `Path` and `PATH`.
 */
function replaceIn(
  own: NodeJS.ProcessEnv,
  others: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const replaced = new Set(
    Object.keys(others).map((name) => name.toUpperCase()),
  );
  const kept = Object.entries(own).filter(([given]) => {
    const name = given.toUpperCase();
    return !name.startsWith("MOODLE_AGENT_") && !replaced.has(name);
  });
  return { ...Object.fromEntries(kept), ...others };
}

/** When each step of a trial was, to tell a slow computer from a stuck program. */
const histories = new WeakMap<Home, Map<string, number>>();
/** The first time that the browser itself, not its other programs, was over. */
const GONE = "browser itself gone";

/** Keeps when this happened, for the log. */
export function note(home: Home, step: string): void {
  histories.get(home)?.set(step, Date.now());
}

const timeBetween = (started: number, at: number) =>
  `${((at - started) / 1000).toFixed(1)} s`;

/** Not in the home folder: many trials look at all that is there. */
const closingsFile = (home: Home) => `${home.folder}.closings`;

/** Has the commands tell how their browsers went away. */
function reporting(home: Home, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const loaded = `--import=${new URL("closings.ts", import.meta.url).href}`;
  return {
    ...env,
    NODE_OPTIONS: [env.NODE_OPTIONS, loaded].filter(Boolean).join(" "),
    FAKE_CLOSINGS: closingsFile(home),
  };
}

const ownClosings: Closing[] = [];
subscribe(CLOSINGS, (closing) => {
  ownClosings.push(closing as Closing);
});

/** How the browsers of a trial went away, with the command or without it. */
export function closingsOf(home: Home): Closing[] {
  const file = closingsFile(home);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  return [
    ...ownClosings.filter(({ profile }) => profile.startsWith(home.folder)),
    ...lines.filter(Boolean).map((line) => JSON.parse(line)),
  ];
}

/** For the log: no path, and nothing of what was on the pages. */
export function shown(closing: Closing): string {
  const { browserMs, wasStopped, othersMs, late, stopped } = closing;
  const { isErased, erasing } = closing;
  const each = (asked: Round["asked"]) =>
    closing.rounds.filter((round) => round.asked === asked);
  const time = ({ ms, isAnswered }: Round) =>
    `${ms}${isAnswered ? "" : " (no answer)"}`;
  const stops = each("stop").map((round) => {
    const programs = round.stops.map(
      ({ type, outcome, code, end, endedMs, threads }) =>
        [
          `${type} ${outcome}${code && ` (${code})`}`,
          end !== "unknown" && `end ${end}`,
          endedMs !== null && `ended by ${endedMs} ms`,
          threads !== null && `still listed with ${threads} threads`,
        ]
          .filter(Boolean)
          .join(", "),
    );
    return `${time(round)} ms [${programs.join("; ")}]`;
  });
  return [
    `closed: browser ${browserMs} ms${wasStopped ? " (stopped)" : ""}`,
    `others ${othersMs} ms`,
    `still there after the usual time: ${late.join(", ") || "none"}`,
    `to be stopped: ${stopped.join(", ") || "none"}`,
    `profile ${isErased ? "erased" : "LEFT"}`,
    `${erasing.tries} tries to erase it${erasing.code && `, last refused with ${erasing.code}`}`,
    `${each("list").length} lists: ${each("list").map(time).join(", ")} ms`,
    `${stops.length} stops: ${stops.join(", ") || "none"}`,
  ].join("; ");
}

/** Its programs: the folder of the trial is in their arguments. */
const listed = (home: Home) => running(basename(home.folder));

/** Those that Windows has not said to be over, if it still lists some. */
export const browserOf = async (home: Home) => active(await listed(home));

/** It goes away by itself when the program that drives it is no more. */
export async function browserGone(home: Home, limitMs?: number): Promise<void> {
  const look = async () => {
    const programs = await listed(home);
    const steps = histories.get(home);
    if (programs.some((program) => kindOf(program) === "main")) {
      steps?.delete(GONE);
    } else if (!steps?.has(GONE)) note(home, GONE);
    return programs;
  };
  await untilOver(look, "the end of the browser", limitMs);
  note(home, "nothing left");
}

/** What it does in the browser. */
const kindOf = ({ arguments: given }: Running) =>
  /--type=([\w-]+)/.exec(given)?.[1] ??
  (given.includes("--database=") ? "crashpad-handler" : "main");

/** The temporary profiles of the browser, even empty. */
export const profileFolders = (home: Home) =>
  readdirSync(home.folder, { recursive: true, encoding: "utf8" })
    .filter((path) => /(^|[\\/])browser-\d+-[^\\/]+$/.test(path))
    .map((path) => join(home.folder, path));

/** The files of the temporary profiles of the browser. */
export const profiles = (home: Home) =>
  home.files().filter((path) => /[\\/]browser-\d+-/.test(path));

/** What to know about a failure on a computer out of reach. No secret. */
async function situation(
  moodle: FakeMoodle,
  home: Home,
  started: number,
): Promise<string> {
  const programs = await listed(home);
  const alive = await active(programs);
  const kinds = programs.map((program) => {
    const kind = kindOf(program);
    return alive.includes(program) ? kind : `${kind} (over)`;
  });
  const requests = moodle.requests.map(
    ({ method, path, connector, at }) =>
      `${connector ? "connector" : "browser"} ${method} ${path} at ${timeBetween(started, at)}`,
  );
  return JSON.stringify({
    requests,
    programs: kinds,
    windows: await windowTitles(programs),
    // An empty one is not the same as none.
    profiles: profileFolders(home).map((folder) => readdirSync(folder)),
    files: home.files().length,
  });
}

/** Where the data goes when a trial signs in without the command. */
export const dataOf = (home: Home) => join(home.folder, "data");
