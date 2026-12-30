#!/usr/bin/env node
/**
 * Stands for the `systemctl --user` of a Linux desktop, for one service. It
 * starts it like systemd does: with few variables, and none of ours. See
 * `systemd.ts`.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

const folder = process.env.FAKE_SYSTEMD ?? "";
const [user, action, ...args] = process.argv.slice(2);
const enabled = join(folder, "enabled");
const pidFile = join(folder, "pid");
appendFileSync(join(folder, "calls"), `${process.argv.slice(2).join(" ")}\n`);
const is = (state: string) => existsSync(join(folder, state));

/** What it keeps of a service: links to its file, for the next sessions. */
const links: string[] = existsSync(enabled)
  ? JSON.parse(readFileSync(enabled, "utf8"))
  : [];
const isLink = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;
/** When the file is gone, so is the service, for all but its links. */
const [known = ""] = links.filter((path) => existsSync(path));

function enable(unit: string): void {
  const { XDG_CONFIG_HOME, HOME = "" } = process.env;
  const user = join(XDG_CONFIG_HOME || join(HOME, ".config"), "systemd/user");
  const paths = ["", "default.target.wants"].map((part) =>
    join(user, part, basename(unit)),
  );
  for (const path of paths) {
    if (isLink(path)) continue;
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(unit, path);
  }
  writeFileSync(enabled, JSON.stringify(paths));
}

function stop(code: number, message = ""): never {
  if (message) process.stderr.write(`${message}\n`);
  process.exit(code);
}

function start(unit: string): void {
  const line = /^ExecStart=(.*)$/m.exec(readFileSync(unit, "utf8"))?.[1] ?? "";
  const words = [...line.matchAll(/"(?:[^"\\]|\\.)*"/g)].map(([word]) =>
    JSON.parse(word).replaceAll("%%", "%"),
  );
  const [command = "", ...given] = words;
  // It takes neither quotes nor backslashes in the path of the program.
  if (!/^:\/[^"'\\]*$/.test(command)) {
    stop(1, "Unit has a bad unit file setting.");
  }
  const log = openSync(join(folder, "log"), "a");
  const session = join(folder, "session.json");
  const child = spawn(command.slice(1), given, {
    cwd: "/",
    env: {
      HOME: "/nowhere",
      // The true one gives `/usr/bin`: the keyring of this computer may be there.
      PATH: "/nowhere",
      LANG: "C.UTF-8",
      ...(existsSync(session) && JSON.parse(readFileSync(session, "utf8"))),
    },
    detached: true,
    stdio: ["ignore", log, log],
  });
  child.on("error", () => {});
  child.unref();
  writeFileSync(pidFile, `${child.pid ?? ""}`);
}

function running(): number {
  const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
  try {
    return pid > 0 && process.kill(pid, 0) ? pid : 0;
  } catch {
    return 0;
  }
}

async function end(): Promise<void> {
  const pid = running();
  if (pid) process.kill(pid, "SIGTERM");
  while (running()) await new Promise((resolve) => setTimeout(resolve, 20));
  rmSync(pidFile, { force: true });
}

if (user !== "--user") stop(1, "Interactive authentication required.");
if (is("absent")) stop(1, "Failed to connect to bus: No medium found");
if (is("refusing")) stop(1, "Access denied");
if (action === "enable") {
  const [now, unit = ""] = args;
  if (now !== "--now" || !existsSync(unit)) stop(1, "Unit does not exist.");
  enable(unit);
  // What runs already is left as it is, even if its file changed.
  if (!is("idle") && !running()) start(unit);
} else if (action === "disable") {
  if (is("holding")) stop(1, "Access denied");
  if (basename(known) !== args[1]) stop(1, `Unit ${args[1]} does not exist.`);
  for (const path of [...links, enabled]) rmSync(path, { force: true });
  await end();
} else if (action === "stop") {
  await end();
} else if (action === "is-enabled") {
  console.info(known ? "enabled" : "not-found");
  process.exit(known ? 0 : 4);
} else if (action === "show") {
  // Only its file is asked for: where it found it, and not where that leads.
  console.info(known);
} else if (action === "login") {
  // Not in the true one: the user opens a session.
  if (known) start(known);
} else if (action === "logout") {
  await end();
}
