import { Connections, healthy } from "../../src/connections.ts";
import { readSettings } from "../../src/settings.ts";
import type { Home } from "../agent.ts";
import { Browser } from "./browser.ts";
import type { FakeMoodle } from "./server.ts";

/** Puts a session, a key or both in the vault of this computer. */
export async function connect(
  home: Home,
  moodle: FakeMoodle,
  ...ways: ("session" | "key")[]
): Promise<Connections> {
  const now = Date.now();
  const browser = new Browser();
  if (ways.includes("session")) await browser.signIn(moodle);
  const value = browser.cookies.get("MoodleSession") ?? "";
  const connections = new Connections(readSettings(home.env));
  await connections.vault.prepare("file");
  await connections.vault.update((secrets) => {
    if (ways.includes("session")) {
      secrets.session = {
        site: moodle.url,
        cookies: [{ name: "MoodleSession", value }],
        signedInAt: now,
        health: healthy(now),
      };
    }
    if (ways.includes("key")) {
      secrets.key = {
        site: moodle.url,
        token: moodle.key,
        health: healthy(now),
      };
    }
  });
  moodle.requests.length = 0;
  return connections;
}
