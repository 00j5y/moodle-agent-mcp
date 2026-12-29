import { readdirSync, readFileSync, readlinkSync } from "node:fs";

/** For tests that need the browser and the keychain of this computer. */
export const onRealSystem = {
  skip:
    !process.env.MOODLE_AGENT_TEST_SYSTEM &&
    "uses the real browser and keychain: set MOODLE_AGENT_TEST_SYSTEM=1",
};

/** What Linux shows to every program about another one. */
export interface Running {
  pid: number;
  arguments: string;
}

/** The programs whose arguments hold this text. Linux only. */
export function running(text: string): Running[] {
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      const data = readFileSync(`/proc/${name}/cmdline`, "utf8");
      return data.includes(text)
        ? [{ pid: Number(name), arguments: data }]
        : [];
    } catch {
      return []; // It ended meanwhile.
    }
  });
}

/** Whether a program waits for connections on the network. Linux only. */
export function isListening(pid: number): boolean {
  const waiting = ["tcp", "tcp6"].flatMap((file) =>
    readFileSync(`/proc/${pid}/net/${file}`, "utf8")
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(([, , , state]) => state === "0A")
      .map((fields) => `socket:[${fields[9]}]`),
  );
  return readdirSync(`/proc/${pid}/fd`).some((name) => {
    try {
      return waiting.includes(readlinkSync(`/proc/${pid}/fd/${name}`));
    } catch {
      return false; // Closed meanwhile.
    }
  });
}
