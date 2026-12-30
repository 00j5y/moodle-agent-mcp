import { spawn } from "node:child_process";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/**
 * What the end of a browser can look like at worst: its window has gone and it
 * has taken its link away, but one of its programs still writes in the profile.
 * FAKE_PAGE is the address it ends up on, with FAKE_SESSION; without them, the
 * user closes the window. FAKE_WAIT is a file without which it does neither.
 *
 * FAKE_PROGRAMS are its other programs, by their type. FAKE_END is how long they
 * take to end; until then, they write again and again if FAKE_WRITES is there,
 * or stand still if FAKE_STUCK is. The browser does not close when it is asked
 * to if FAKE_DEAF is there. FAKE_PATH is the path that these programs show.
 */
const given = (name: string) =>
  process.argv
    .find((argument) => argument.startsWith(`--${name}=`))
    ?.replace(/^.*?=/, "");
const profile =
  given("user-data-dir") ?? given("database")?.replace(/.crashes$/, "") ?? "";
const {
  FAKE_PAGE,
  FAKE_SESSION,
  FAKE_WAIT,
  FAKE_PROGRAMS = "last",
  FAKE_END = "1000",
  FAKE_WRITES,
  FAKE_STUCK,
  FAKE_DEAF,
  FAKE_PATH = process.execPath,
} = process.env;
const CRASHES = "crashpad-handler";

function write(name: string) {
  mkdirSync(join(profile, "Default"), { recursive: true });
  writeFileSync(join(profile, "Default", name), "");
}

if (given("type") || given("database")) {
  // Until the end of the main one.
  process.stdin.resume();
  await new Promise((resolve) => process.stdin.on("close", resolve));
  if (FAKE_STUCK) process.kill(process.pid, "SIGSTOP");
  // As soon as the profile is erased, or else a little later.
  const limit = Date.now() + Number(FAKE_END);
  while ((FAKE_WRITES || existsSync(profile)) && Date.now() < limit) {
    if (FAKE_WRITES) write("Preferences");
    await sleep(10);
  }
  write("Preferences");
} else {
  write("Visited");
  const self = fileURLToPath(import.meta.url);
  for (const type of FAKE_PROGRAMS.split(",")) {
    // As in a real one, this program has no type and names another folder.
    const options =
      type === CRASHES
        ? [`--database=${join(profile, "crashes")}`]
        : [`--type=${type}`, `--user-data-dir=${profile}`];
    spawn(process.execPath, [self, ...options], {
      argv0: FAKE_PATH,
      stdio: ["pipe", "ignore", "ignore"],
      detached: true,
    }).unref();
  }

  const output = createWriteStream("", { fd: 4 });
  const say = (message: object) => output.write(`${JSON.stringify(message)}\0`);
  const goOn = async () => {
    while (FAKE_WAIT && !existsSync(FAKE_WAIT)) await sleep(10);
    if (FAKE_PAGE) show(FAKE_PAGE);
    else process.exit();
  };
  const show = (url: string) => {
    const targetInfo = { targetId: "page", type: "page", url };
    say({ method: "Target.targetInfoChanged", params: { targetInfo } });
  };
  const cookies = [
    { name: "MoodleSession", value: FAKE_SESSION, domain: "127.0.0.1" },
  ];
  const answers: Record<string, object> = {
    "Target.attachToTarget": { sessionId: "session" },
    "Network.getCookies": { cookies },
  };
  let rest = "";
  const input = createReadStream("", { fd: 3, encoding: "utf8" });
  input.on("data", (text) => {
    const messages = (rest + text).split("\0");
    rest = messages.pop() ?? "";
    for (const message of messages) {
      const { id, method } = JSON.parse(message);
      say({ id, result: answers[method] ?? {} });
      if (method === "Target.setDiscoverTargets") show("about:blank");
      if (method === "Page.navigate") goOn();
      if (method === "Browser.close" && !FAKE_DEAF) process.exit();
    }
  });
  input.on("end", () => process.exit());
}
