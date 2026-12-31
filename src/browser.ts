import { type ChildProcess, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { EventEmitter, once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { type Run, runProgram } from "./keychain.ts";
import { createPrivately, fileProblem } from "./private-file.ts";
import { Problem } from "./problem.ts";
import {
  commandOf,
  isIn,
  isInUse,
  isOlder,
  listPrograms,
  type Program,
  programsWith,
  type Stop,
  type Stops,
  stopPrograms,
} from "./programs.ts";
import { environmentForOthers } from "./settings.ts";

const ANSWER_MS = 30_000;
/** What the browser has to end by itself, then its other programs. */
const CLOSING_MS = 5_000;
const HELD_MS = 3_000;
/** The other program of a browser that writes last. */
const CRASHES = "crashpad-handler";
/** All of it, stops by force and erasing included. `slow` promises the rest. */
const CLOSED_MS = CLOSING_MS + 30_000;
const PROFILE = /^browser-(\d+)-/;

export interface Page {
  id: string;
  url: URL;
}

export interface BrowserCookie {
  name: string;
  value: string;
  /** Starts with a dot when the cookie also goes to the sites below. */
  domain: string;
}

/** Told how the browser goes away. */
export interface LeftBehind {
  /** It does not end by itself: closing it takes 30 seconds more at most. */
  slow(): void;
  /** These two: the temporary profiles that could not be erased. */
  left(profile: string): void;
  older(profile: string): void;
}

/** How a browser went away. */
export interface Closing {
  profile: string;
  /** How long the browser took to end, then its other programs. */
  browserMs: number;
  othersMs: number;
  wasStopped: boolean;
  /** What was still there after the usual time, then what was stopped. */
  late: string[];
  stopped: string[];
  isErased: boolean;
  erasing: Erasing;
  /** What the system was asked meanwhile, in turn. */
  rounds: Round[];
}

/** How many times its profile was erased, and what the system last refused. */
interface Erasing {
  tries: number;
  code: string;
}

/** How long it took to answer, and what came of each program to stop. */
export interface Round {
  asked: "list" | "stop";
  ms: number;
  isAnswered: boolean;
  /** Each one by what it does in the browser. */
  stops: (Omit<Stop, "pid"> & {
    type: string;
    /** What it still has to run in the list that follows, when it is there. */
    threads: number | null;
  })[];
}

/** Nothing listens to it but the tests: they show it for a computer out of reach. */
export const CLOSINGS = "moodle-agent-mcp:browser-closed";
const closings = channel(CLOSINGS);

/**
 * A window of a browser that is already installed. It is driven through a pipe
 * that only this process holds, never through a port, and it is private: what
 * the user types there is not written on the disk.
 */
export class Browser extends EventEmitter {
  /** Goes up each time something happens in the window. */
  changes = 0;
  readonly #process: ChildProcess;
  readonly #program: string;
  readonly #profile: string;
  readonly #told: Omit<LeftBehind, "older">;
  readonly #pages = new Map<string, URL | null>();
  readonly #waiting = new Map<number, (answer: Message | null) => void>();
  readonly #startedAt = Date.now();
  #lastId = 0;
  #hadPage = false;
  /** How the command lines of its other programs start. */
  #helpers: string[] = [];
  /** The number of its main one, when it is not the one that was started. */
  #main: number | null = null;
  /** When the one that was started ended: its number was its own until then. */
  #endedAt = 0;
  #closing: Promise<void> | undefined;

  private constructor(
    child: ChildProcess,
    program: string,
    profile: string,
    told: Omit<LeftBehind, "older">,
  ) {
    super();
    this.#process = child;
    this.#program = program;
    this.#profile = profile;
    this.#told = told;
    // The exit is what matters, however it comes.
    child.on("error", () => this.#stopped());
    child.on("exit", () => {
      this.#endedAt = Date.now();
      this.#stopped();
    });
    // Without a free file descriptor, it does not even have its streams.
    const [, , , input, output] = (child.stdio ?? []) as unknown as [
      null,
      null,
      null,
      Writable | undefined,
      Readable | undefined,
    ];
    input?.on("error", () => {});
    output?.on("error", () => {});
    let rest = "";
    output?.setEncoding("utf8").on("data", (text: string) => {
      const messages = (rest + text).split("\0");
      rest = messages.pop() ?? "";
      for (const message of messages) this.#receive(JSON.parse(message));
    });
  }

  /**
   * `folder` receives the profile of the browser. `close` erases it, or tells
   * `left` that it stays. `older` is told those of other sign-ins that stay.
   */
  static async open(
    folder: string,
    address: URL,
    { older, ...told }: LeftBehind,
  ): Promise<Browser> {
    const program = findBrowser();
    if (
      process.platform === "linux" &&
      !process.env.DISPLAY &&
      !process.env.WAYLAND_DISPLAY
    ) {
      throw new Problem("noScreen");
    }
    for (const profile of await removeProfiles(folder)) older(profile);
    const profile = newProfile(folder);
    const child = spawn(program, [...FLAGS, `--user-data-dir=${profile}`], {
      env: {
        ...environmentForOthers(),
        // What a crash saves can hold what was typed: erase it with the rest.
        BREAKPAD_DUMP_LOCATION: join(profile, "crashes"),
      },
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    });
    const browser = new Browser(child, program, profile, told);
    try {
      await browser.#start(address);
      return browser;
    } catch (error) {
      await browser.close();
      throw error;
    }
  }

  async #start(address: URL): Promise<void> {
    await this.#send("Target.setDiscoverTargets", { discover: true });
    while (this.pages().length === 0) {
      const seen = this.changes;
      if (this.isClosed) throw this.#failedAt("first page");
      await this.changed(seen, AbortSignal.timeout(ANSWER_MS)).catch(() => {
        throw this.#failedAt("first page");
      });
    }
    this.#recognize();
    // Not in the arguments of the browser: other users could read them. The
    // answer comes with the page: a slow site must not look like a failure.
    const [page] = this.pages();
    const url = address.href;
    this.#onPage(page?.id ?? "", "Page.navigate", { url }).catch(() => {});
  }

  get #isRunning(): boolean {
    const { exitCode, signalCode, pid } = this.#process;
    return pid !== undefined && exitCode === null && signalCode === null;
  }

  get isClosed(): boolean {
    // On macOS, the browser goes on without any window.
    return !this.#isRunning || (this.#hadPage && this.#pages.size === 0);
  }

  pages(): Page[] {
    return [...this.#pages].flatMap(([id, url]) => (url ? [{ id, url }] : []));
  }

  /** Waits until something happens after `seen`, a value of `changes`. */
  async changed(seen: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.changes === seen) await once(this, "change", { signal });
  }

  /** Only the cookies the browser would send to this address. */
  async cookiesFor(page: Page, address: URL): Promise<BrowserCookie[]> {
    const { cookies } = await this.#onPage(page.id, "Network.getCookies", {
      urls: [address.href],
    });
    return cookies as BrowserCookie[];
  }

  /**
   * Closes the window and erases everything the browser wrote. What does not end
   * by itself is stopped by force. Takes 35 seconds at most.
   */
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    const started = Date.now();
    const limit = started + CLOSED_MS;
    // The first page may never have come.
    if (this.#helpers.length === 0) this.#recognize();
    const wasStopped = await this.#endBrowser();
    const ended = Date.now();
    const result = await eraseOnceUnused(this.#profile, limit, {
      helpers: this.#helpers,
      // A number that has not ended yet is still its own.
      mains: () => [this.#main, this.#isRunning ? this.#process.pid : null],
      held: new Map([[this.#process.pid ?? 0, this.#endedAt]]),
      slow: () => {
        if (!wasStopped) this.#told.slow();
      },
    });
    const closing: Closing = {
      profile: this.#profile,
      browserMs: ended - started,
      othersMs: Date.now() - ended,
      wasStopped,
      ...result,
    };
    closings.publish(closing);
    if (!result.isErased) this.#told.left(this.#profile);
  }

  /** While the browser is there: it takes its number away when it ends. */
  #recognize(): void {
    this.#helpers = helpersOf(this.#program, this.#profile);
    this.#main = browserOf(this.#profile);
  }

  /** Whether it had to be stopped by force. */
  async #endBrowser(): Promise<boolean> {
    const child = this.#process;
    const isRunning = () => this.#isRunning;
    if (!isRunning()) return false;
    const exit = once(child, "exit");
    const patience = () => sleep(CLOSING_MS, null, { ref: false });
    this.#send("Browser.close").catch(() => {});
    await Promise.race([exit, patience()]);
    if (!isRunning()) return false;
    this.#told.slow();
    child.kill("SIGKILL");
    // Even so, a program can be held by its system.
    await Promise.race([exit, patience()]);
    return true;
  }

  async #onPage(targetId: string, method: string, params: object) {
    const { sessionId } = await this.#send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    return this.#send(method, params, `${sessionId}`);
  }

  async #send(method: string, params: object = {}, sessionId?: string) {
    if (this.#process.pid === undefined || this.#process.exitCode !== null) {
      throw this.#failedAt(method);
    }
    this.#lastId += 1;
    const id = this.#lastId;
    const input = this.#process.stdio[3] as Writable;
    const answer = await new Promise<Message | null>((resolve) => {
      const timer = setTimeout(() => settle(null), ANSWER_MS);
      const settle = (message: Message | null) => {
        clearTimeout(timer);
        this.#waiting.delete(id);
        resolve(message);
      };
      this.#waiting.set(id, settle);
      input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
    if (!answer?.result) throw this.#failedAt(method);
    return answer.result;
  }

  /** Tells what stopped, for a computer where nobody can look. No address. */
  #failedAt(step: string): Problem {
    const { pid, exitCode, signalCode } = this.#process;
    const seconds = Math.round((Date.now() - this.#startedAt) / 1000);
    const state =
      pid === undefined
        ? "not started"
        : exitCode === null && signalCode === null
          ? "still running"
          : `exit ${exitCode ?? signalCode}`;
    return new Problem("browserFailed", `${step}, ${seconds} s, ${state}`);
  }

  #receive(message: Message): void {
    if (message.id !== undefined) {
      this.#waiting.get(message.id)?.(message);
      return;
    }
    const { targetInfo, targetId } = message.params ?? {};
    if (message.method === "Target.targetDestroyed" && targetId) {
      this.#pages.delete(targetId);
    } else if (targetInfo?.type === "page") {
      this.#pages.set(targetInfo.targetId, URL.parse(targetInfo.url));
      this.#hadPage = true;
    } else return;
    this.#changed();
  }

  #stopped(): void {
    for (const settle of [...this.#waiting.values()]) settle(null);
    this.#changed();
  }

  #changed(): void {
    this.changes += 1;
    this.emit("change");
  }
}

interface Message {
  id?: number;
  result?: Record<string, unknown>;
  method?: string;
  params?: {
    targetId?: string;
    targetInfo?: { targetId: string; type: string; url: string };
  };
}

const FLAGS = [
  "--remote-debugging-pipe",
  // Edge has its own name for a private window.
  "--incognito",
  "--inprivate",
  "--no-first-run",
  "--no-default-browser-check",
  // Neither the user's keychain nor their account is needed here.
  "--password-store=basic",
  "--use-mock-keychain",
  "--disable-sync",
  "--disable-extensions",
  // Downloads and reports the user did not ask for.
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-breakpad",
  "about:blank",
];

function newProfile(folder: string): string {
  try {
    // The process number tells later whether the profile was left behind.
    const prefix = join(folder, `browser-${process.pid}-`);
    return createPrivately(prefix, () => mkdtempSync(prefix));
  } catch (error) {
    throw fileProblem(error, folder);
  }
}

/**
 * How the command lines of the other programs of a browser start, up to what its
 * main program cannot have at this place, whatever it is given. Empty when it is
 * not certain: none of them is then stopped by force.
 */
export function helpersOf(
  program: string,
  profile: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  try {
    if (platform === "linux") {
      // What was started is often a script, or another program that starts the
      // browser. Only the browser itself writes its number in its profile.
      const pid = browserOf(profile) ?? Number.NaN;
      if (!commandOf(pid).includes(basename(profile))) return [];
      const path = readlinkSync(`/proc/${pid}/exe`);
      return [
        // A browser that is given a type first is not a main one.
        `${path} --type=`,
        // Without the usual protections of the system, this one starts it.
        `${join(dirname(path), "chrome-sandbox")} ${path} --type=`,
        `${join(dirname(path), "msedge-sandbox")} ${path} --type=`,
        // The ones that save crashes, in Chrome and Edge.
        `${join(dirname(path), "chrome_crashpad_handler")} `,
        `${join(dirname(path), "msedge_crashpad_handler")} `,
      ];
    }
    const paths = [program, realpathSync.native(program)];
    if (platform === "win32") return paths.map((path) => `${path} --type=`);
    // On macOS, they have programs of their own, away from the main one.
    return paths.flatMap((path) => {
      const [application] = /^\/.*?\.app\//.exec(path) ?? [];
      return application ? [`${application}Contents/Frameworks/`] : [];
    });
  } catch {
    return [];
  }
}

/**
 * Whether this is certainly one of these other programs, and one that uses this
 * profile. Its path alone does not tell: the usual browser of the user can have
 * the same, and anything in its arguments. macOS does not show where each one
 * ends, nor does Linux once a browser has written them again: only a text made
 * for it could then pass for an option, so two profiles are one too many.
 */
export function isHelper(
  command: string,
  helpers: string[],
  profiles: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const isWindows = platform === "win32";
  const given = comparable(isWindows ? separated(command) : command, platform);
  const line = given.replaceAll("\0", " ");
  const isKnown = (start: string) =>
    line.startsWith(comparable(start, platform));
  if (!helpers.some(isKnown)) return false;
  const end = given.includes("\0") ? "\0" : " ";
  const text = `${given}${end}`;
  const [, used, another] = text.split(`${end}--user-data-dir=`);
  if (another !== undefined) return false;
  return profiles.some((profile) => {
    const path = comparable(profile, platform);
    // The ones that save crashes only name a folder in it.
    return used === undefined
      ? text.includes(`${end}--database=${path}${isWindows ? "\\" : "/"}`)
      : used.startsWith(`${path}${end}`);
  });
}

/**
 * Those of these helpers that do not belong to another browser. One that is
 * given this profile as a text can hand it on to its own, in the very form of an
 * option: stopping them would bring it down. So each one must lead, from parent
 * to parent, to a main program of this window, or to none: a helper whose
 * browser has ended. At the least doubt, it is left alone.
 */
export function withoutOthers(
  helpers: Program[],
  all: Program[],
  name: string,
  mains: (number | null | undefined)[],
  platform: NodeJS.Platform = process.platform,
  self = process.ppid,
): Program[] {
  const known = new Map(all.map((program) => [program.pid, program]));
  const own = new Set(helpers.map(({ pid }) => pid));
  // They are never given another parent on Windows: its number stays, until
  // another program gets it, that has then started after them.
  const parentOf = ({ parent, startedAt }: Program) => {
    const found = known.get(parent);
    const isLater =
      platform === "win32" &&
      Number(startedAt) > 0 &&
      BigInt(found?.startedAt || 0) > BigInt(startedAt);
    return isLater ? undefined : found;
  };
  // Elsewhere, the system takes them over. On Linux, one of the programs above
  // this one can do it, such as the session of the user: none is a browser that
  // has this profile, which is newer than they are.
  const adopters = new Set([1]);
  if (platform === "linux") {
    let above = known.get(self);
    while (above && !adopters.has(above.pid)) {
      if (!above.command.includes(name)) adopters.add(above.pid);
      above = known.get(above.parent);
    }
  }
  const isOwn = (helper: Program) => {
    let last = helper;
    // Numbers given again could make a circle.
    for (const _ of helpers) {
      const parent = parentOf(last);
      if (mains.includes(parent?.pid) && parent?.command.includes(name)) {
        return true;
      }
      if (!parent || !own.has(parent.pid)) {
        return platform === "win32" ? !parent : adopters.has(last.parent);
      }
      last = parent;
    }
    return false;
  };
  return helpers.filter(isOwn);
}

/**
 * The other programs of a browser can end after it, and write until then: a
 * profile erased too early comes back. They end when they see that it has, the
 * one that saves crashes after all the others. One that is stuck never does,
 * and those that wait for it neither: past the usual time, they are stopped.
 * Any other program that has this profile in its arguments is left alone, and
 * the profile with it: it can be the usual browser of the user, or one of the
 * other programs of that one, that would bring it down. The main one of
 * this window needs no such search: it was stopped as the one that was started,
 * and nobody else can have its number until it has ended.
 * A script can stand between the two: it then ends once the others have.
 *
 * Windows can show the main one after it has ended, when its number could be
 * that of another. One that started before `held`, the last time when each
 * number was certainly its own, is still the same: another one that has its
 * number can only have started later.
 *
 * Windows can show a program long after it was stopped. Nothing can be asked of
 * it any more, and it runs nothing: it does not keep the profile from being
 * erased, only the files that it still holds do. The one that saves crashes is
 * waited for all the same.
 */
export async function eraseOnceUnused(
  profile: string,
  limit: number,
  {
    helpers,
    mains,
    held = new Map(),
    slow,
    patienceMs = CLOSING_MS,
    platform = process.platform,
    run,
  }: {
    helpers: string[];
    mains: () => (number | null | undefined)[];
    held?: Map<number, number>;
    slow: () => void;
    patienceMs?: number;
    platform?: NodeJS.Platform;
    run?: Run;
  },
) {
  const name = basename(profile);
  // Browsers can follow the links that lead to it.
  const profiles = [profile, realPathOf(profile)];
  const patience = Date.now() + patienceMs;
  let grace = 0;
  const late = new Set<string>();
  const stopped = new Set<string>();
  const rounds: Round[] = [];
  const erasing: Erasing = { tries: 0, code: "" };
  let isErased = false;
  // The system has set their end: those that need not be stopped any more, then
  // those that need not be waited for either.
  const ending: Program[] = [];
  const over: Program[] = [];
  // On Windows, stopping them also tells what is left.
  let left: string | null = null;
  while (true) {
    const isLate = Date.now() > patience;
    const timeLeft = () => Math.max(limit - HELD_MS - Date.now(), 1);
    const asked = Date.now();
    for (const pid of mains()) if (pid) held.set(pid, asked);
    const list = left ?? (await listPrograms(platform, run, timeLeft()));
    if (left === null) {
      const ms = Date.now() - asked;
      const isAnswered = list !== null;
      rounds.push({ asked: "list", ms, isAnswered, stops: [] });
    }
    left = null;
    if (!isInUse(name, list, over)) {
      // Looked at once more after it was erased: nothing came back.
      if (isErased && !existsSync(profile)) break;
      isErased = await removeProfile(profile, erasing);
      // Those that are still there can hold a file for a while.
      if (!isInUse(name, list) || timeLeft() === 1) break;
    } else if (isLate) {
      // One that can still write is back.
      if (list !== null) isErased = false;
      const programs = programsWith(name, list ?? "");
      const known = [
        ...mains(),
        ...programs
          .filter((program) => isOlder(program, held.get(program.pid) ?? 0))
          .map(({ pid }) => pid),
      ];
      const own = withoutOthers(
        programs.filter(({ command }) =>
          isHelper(command, helpers, profiles, platform),
        ),
        programsWith("", list ?? ""),
        name,
        known,
        platform,
      );
      // The main one was stopped too. Only Windows can tell more of its end.
      if (platform === "win32") {
        own.push(...programs.filter(({ pid }) => known.includes(pid)));
      }
      if (stopped.size === 0) {
        for (const program of programs) {
          const kind = describe(program);
          late.add(own.includes(program) ? kind : `another (${kind})`);
        }
        if (own.length > 0) slow();
      }
      if (timeLeft() === 1) break;
      const awaited = own.filter((program) => !isIn(over, program));
      if (awaited.length === 0 && Date.now() > grace) break;
      const active = awaited.filter((program) => !isIn(ending, program));
      if (active.length > 0) {
        for (const program of active) stopped.add(describe(program));
        const { round, stops, programs } = await stopRound(
          active,
          timeLeft(),
          platform,
          run,
        );
        rounds.push(round);
        left = programs;
        grace = Date.now() + HELD_MS;
        // An answer that was cut proves nothing.
        for (const program of programs === null ? [] : active) {
          const end = stops.find(({ pid }) => pid === program.pid)?.end;
          if (end !== "decided" && end !== "complete") continue;
          ending.push(program);
          const isLast = describe(program) === CRASHES;
          if (end === "complete" || !isLast) over.push(program);
        }
      }
    }
    if (left === null) await sleep(100);
  }
  return {
    late: [...late],
    stopped: [...stopped],
    isErased: isErased && !existsSync(profile),
    erasing,
    rounds,
  };
}

/** Ends each argument as Linux does. A quote after a backslash is a text. */
function separated(command: string): string {
  return command
    .replace(/(?<!\\)(?:\\\\)*\\"/g, "?")
    .replace(/"([^"]*)"|\s+/g, (_, quoted?: string) => quoted ?? "\0");
}

/** On Windows, the list has a `?` for each accent. It has no line break. */
function comparable(text: string, platform: NodeJS.Platform): string {
  const shown = text.replace(/\s/g, " ").replace(/[^\0-~]/g, "?");
  return platform === "win32" ? shown.toLowerCase() : shown;
}

function realPathOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** What it does in the browser, without any path. */
function describe({ command }: { command: string }): string {
  const [, type] = /\W--type=([\w-]+)/.exec(command) ?? [];
  if (type) return type;
  if (/\W--database=/.test(command)) return CRASHES;
  return /\W--user-data-dir=/.test(command) ? "main" : "not a browser";
}

/** Stops them, and keeps what came of it for the tests. */
async function stopRound(
  programs: Program[],
  timeoutMs: number,
  platform?: NodeJS.Platform,
  run?: Run,
) {
  const asked = Date.now();
  const nothing: Stops = { stops: [], programs: null };
  const answer = await stopPrograms(programs, platform, run, timeoutMs).catch(
    () => nothing,
  );
  const after = programsWith("", answer.programs ?? "");
  const round: Round = {
    asked: "stop",
    ms: Date.now() - asked,
    isAnswered: answer.stops.length === programs.length,
    stops: answer.stops.map(({ pid, ...stop }) => {
      const program = programs.find((one) => one.pid === pid);
      const still = after.find((one) => program && isIn([program], one));
      return {
        type: program ? describe(program) : "another",
        ...stop,
        threads: still?.threads ?? null,
      };
    }),
  };
  return { round, ...answer };
}

/**
 * Erases what sign-ins stopped by force left behind. Returns the profiles that
 * stay: one of their programs seems to be running, or the system refused.
 */
export async function removeProfiles(
  folder: string,
  platform: NodeJS.Platform = process.platform,
  run: Run = runProgram,
): Promise<string[]> {
  if (!existsSync(folder)) return [];
  const left: string[] = [];
  const alone: string[] = [];
  for (const name of readdirSync(folder)) {
    const [, pid] = PROFILE.exec(name) ?? [];
    if (!pid) continue;
    const profile = join(folder, name);
    const programs = [Number(pid), browserOf(profile)];
    const isOpen = programs.some((program) => program && isAlive(program));
    (isOpen ? left : alone).push(profile);
  }
  if (alone.length === 0) return left;
  // The browser goes away a moment after the program that opened it. It takes
  // its link away first, then writes its settings: only the end of its programs
  // counts. One list is enough for all, but only here: whoever could start a
  // browser on one of these profiles had already ended.
  const programs = await listPrograms(platform, run);
  for (const profile of alone) {
    const isOpen = isInUse(basename(profile), programs);
    if (isOpen || !(await removeProfile(profile))) left.push(profile);
  }
  return left;
}

/** Windows has no such link. */
function browserOf(profile: string): number | null {
  try {
    const [pid] =
      /\d+$/.exec(readlinkSync(join(profile, "SingletonLock"))) ?? [];
    return pid ? Number(pid) : null;
  } catch {
    return null;
  }
}

/**
 * False when it stays. Another program, such as an antivirus, can hold a file
 * for a moment. `maxRetries` would start again for the file, for its folder and
 * for the profile, each time in full: eleven minutes for one file.
 */
async function removeProfile(
  path: string,
  erasing: Erasing = { tries: 0, code: "" },
): Promise<boolean> {
  const limit = Date.now() + HELD_MS;
  while (true) {
    erasing.tries += 1;
    await rm(path, { recursive: true, force: true }).catch(({ code }) => {
      erasing.code = `${code}`;
    });
    if (!existsSync(path)) return true;
    if (Date.now() > limit) return false;
    await sleep(100);
  }
}

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Only browsers that can be driven through a pipe. Downloads nothing. */
export function findBrowser(): string {
  const chosen = process.env.MOODLE_AGENT_BROWSER?.trim();
  const found = (chosen ? [chosen] : knownBrowsers()).find(isUsable);
  if (!found) throw new Problem("browserMissing");
  return found;
}

function isUsable(path: string): boolean {
  return existsSync(path) && !isSnap(realpathSync(path));
}

/** Snap hides our folder from its programs, and theirs from us. */
export function isSnap(path: string): boolean {
  return /^\/(snap|usr\/bin\/snap)\b/.test(path);
}

function knownBrowsers(): string[] {
  const { env, platform } = process;
  if (platform === "win32") {
    const folders = [
      env.ProgramFiles,
      env["ProgramFiles(x86)"],
      env.LOCALAPPDATA,
    ];
    return [
      "Google\\Chrome\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      "Chromium\\Application\\chrome.exe",
    ].flatMap((program) =>
      folders.flatMap((folder) => (folder ? [join(folder, program)] : [])),
    );
  }
  if (platform === "darwin") {
    const folders = ["/Applications", join(env.HOME ?? "", "Applications")];
    return ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]
      .map((name) => `${name}.app/Contents/MacOS/${name}`)
      .flatMap((program) => folders.map((folder) => join(folder, program)));
  }
  return [
    "/opt/google/chrome/chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/microsoft/msedge/msedge",
    "/usr/bin/microsoft-edge-stable",
    "/opt/brave.com/brave/brave",
    "/usr/bin/brave-browser",
    "/usr/bin/chromium",
  ];
}
