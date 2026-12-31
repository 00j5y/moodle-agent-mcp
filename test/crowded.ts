import childProcess, { ChildProcess } from "node:child_process";
import { closeSync, openSync, readdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { devNull } from "node:os";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { Browser } from "../src/browser.ts";
import { extractText } from "../src/documents.ts";
import { runProgram } from "../src/keychain.ts";
import { Store } from "../src/store.ts";

// Starts programs when this computer has no file descriptor left, then once it
// has some again. Says what came out of it.

const [, , folder = ""] = process.argv;

// As `main.ts` does. The warning of Node.js 22 about SQLite comes once all the
// files are taken: on macOS, opening this to show it would take one more.
void process.stderr;

/** Leaves only a few, and returns what gives the others back. */
function useEverything(left = 0): () => void {
  if (process.platform === "win32") return refuseToStart();
  const files: number[] = [];
  try {
    while (true) files.push(openSync(devNull, "r"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EMFILE") throw error;
  }
  for (const file of files.splice(0, left)) closeSync(file);
  return () => {
    for (const file of files) closeSync(file);
  };
}

/** Windows has no such limit: this does what Node.js does on the others. */
function refuseToStart(): () => void {
  const { spawn } = childProcess;
  const refuse = () => {
    const child = new ChildProcess();
    const error = Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" });
    process.nextTick(() => {
      child.emit("error", error);
      child.emit("close", -1);
    });
    return child;
  };
  const use = (start: unknown) => {
    Object.assign(childProcess, { spawn: start });
    syncBuiltinESMExports();
  };
  use(refuse);
  return () => use(spawn);
}

const attempts = {
  read: () => extractText(Buffer.from("Bonjour"), "text"),
  run: () => runProgram(process.execPath, ["--print", "6 * 7"]),
};

async function tryAll() {
  const entries = Object.entries(attempts).map(async ([name, attempt]) => {
    try {
      return [name, await attempt()];
    } catch (error) {
      return [name, `${error}`];
    }
  });
  return Object.fromEntries(await Promise.all(entries));
}

const said: unknown[] = [];
// The first start of all fails too: nothing was prepared by an earlier one.
for (const _ of [1, 2]) {
  const giveBack = useEverything();
  said.push(await tryAll());
  giveBack();
  said.push(await tryAll());
}

// Enough to look in its folder, not to start a browser there.
const giveBack = useEverything(2);
const address = new URL("https://moodle.example.org");
const ignore = () => {};
const told = { slow: ignore, left: ignore, older: ignore };
const asked = Browser.open(folder, address, told);
const opening = asked.catch((error) => error);
await turn();
giveBack();
const { code } = await opening;
// Other programs can leave their own files there, as PowerShell does.
const profiles = readdirSync(folder).filter((name) => /^browser-/.test(name));
said.push({ browser: code, profiles });

// What SQLite says does not tell this from a full disk.
const store: string[] = [];
for (const left of [0, 1, 2, 3, 4, 50]) {
  const giveBack = useEverything(left);
  const forget = Store.use(join(folder, "calendar.db"), ({ deliveries }) =>
    deliveries.pause("mail", 0, left),
  );
  store.push(
    await forget.then(
      () => "written",
      ({ code }) => code,
    ),
  );
  giveBack();
}
said.push({ store });
console.log(JSON.stringify(said));
