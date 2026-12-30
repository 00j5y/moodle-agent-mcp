#!/usr/bin/env node
/**
 * Stands for the `secret-tool` of a Linux desktop, with the exit codes and the
 * messages seen with version 0.21 and GNOME Keyring. See `keyring.ts`.
 */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const folder = process.env.FAKE_KEYRING ?? "";
const file = join(folder, "entries.json");
const [action = "", ...args] = process.argv.slice(2);
appendFileSync(join(folder, "calls"), `${[action, ...args].join(" ")}\n`);

function stop(code: number, message = ""): never {
  if (message) process.stderr.write(`secret-tool: ${message}\n`);
  process.exit(code);
}

/** Others can read meanwhile: they find all of it, before or after. */
function save(): void {
  const next = `${file}-${process.pid}`;
  writeFileSync(next, JSON.stringify(entries));
  renameSync(next, file);
}

if (existsSync(join(folder, "absent"))) {
  stop(1, "Cannot autolaunch D-Bus without X11 $DISPLAY");
}
const entries = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const name = args.filter((arg) => !arg.startsWith("--")).join(" ");
const isLocked = existsSync(join(folder, "locked"));

if (action === "store") {
  if (isLocked) stop(1, "Cannot create an item in a locked collection");
  const secret = readFileSync(0, "utf8");
  if (!existsSync(join(folder, "forgetful"))) entries[name] = secret;
  if (existsSync(join(folder, "taken"))) entries[name] = "0".repeat(64);
  if (existsSync(join(folder, "closing"))) {
    writeFileSync(join(folder, "locked"), "");
  }
  save();
} else if (action === "clear") {
  if (isLocked || !(name in entries)) stop(1);
  if (existsSync(join(folder, "slow"))) {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  delete entries[name];
  save();
} else if (!(name in entries)) {
  stop(action === "search" ? 0 : 1);
} else if (action === "search") {
  process.stdout.write("[/1]\nlabel = moodle-agent-mcp\n");
  if (isLocked) stop(0, "Cannot get secret of a locked object");
} else {
  if (isLocked || existsSync(join(folder, "unreadable"))) stop(1);
  while (existsSync(join(folder, "asking"))) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  process.stdout.write(entries[name]);
}
