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
 * user closes the window. FAKE_END is how long the last program takes to end.
 */
const given = (name: string) =>
  process.argv
    .find((argument) => argument.startsWith(`--${name}=`))
    ?.replace(/^.*?=/, "");
const profile = given("user-data-dir") ?? "";
const { FAKE_PAGE, FAKE_SESSION, FAKE_END = "1000" } = process.env;

function write(name: string) {
  mkdirSync(join(profile, "Default"), { recursive: true });
  writeFileSync(join(profile, "Default", name), "");
}

if (given("type") === "last") {
  // Until the end of the main one.
  process.stdin.resume();
  await new Promise((resolve) => process.stdin.on("close", resolve));
  // As soon as the profile is erased, or else a little later.
  const limit = Date.now() + Number(FAKE_END);
  while (existsSync(profile) && Date.now() < limit) await sleep(10);
  write("Preferences");
} else {
  write("Visited");
  const self = fileURLToPath(import.meta.url);
  const last = [self, "--type=last", `--user-data-dir=${profile}`];
  spawn(process.execPath, last, {
    stdio: ["pipe", "ignore", "ignore"],
    detached: true,
  }).unref();

  const output = createWriteStream("", { fd: 4 });
  const say = (message: object) => output.write(`${JSON.stringify(message)}\0`);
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
      if (method === "Page.navigate" && FAKE_PAGE) show(FAKE_PAGE);
      if (method === "Browser.close") process.exit();
      if (method === "Page.navigate" && !FAKE_PAGE) process.exit();
    }
  });
  input.on("end", () => process.exit());
}
