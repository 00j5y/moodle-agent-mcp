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
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

const folder = process.env.FAKE_SYSTEMD ?? "";
const [user, action, ...args] = process.argv.slice(2);
const link = join(folder, "enabled");
const pidFile = join(folder, "pid");
appendFileSync(join(folder, "calls"), `${process.argv.slice(2).join(" ")}\n`);
const is = (state: string) => existsSync(join(folder, state));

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
      PATH: "/usr/bin:/bin",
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
  writeFileSync(link, unit);
  // What runs already is left as it is, even if its file changed.
  if (!is("idle") && !running()) start(unit);
} else if (action === "disable") {
  if (is("holding")) stop(1, "Access denied");
  const known = existsSync(link) ? readFileSync(link, "utf8") : "";
  if (basename(known) !== args[1]) stop(1, `Unit ${args[1]} does not exist.`);
  rmSync(link);
  await end();
} else if (action === "is-enabled") {
  if (!existsSync(link)) stop(4, "not-found");
  console.info("enabled");
} else if (action === "login") {
  // Not in the true one: the user opens a session.
  if (existsSync(link)) start(readFileSync(link, "utf8"));
} else if (action === "logout") {
  await end();
}
