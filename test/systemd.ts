import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const STATES = ["absent", "refusing", "holding", "idle"] as const;
const TOOL = fileURLToPath(new URL("systemctl.ts", import.meta.url));

/** What starts programs for one test, on Linux. */
export class Systemd {
  readonly folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-systemd-"));

  /** When a file of tests is stopped, nothing that it started goes on. */
  readonly #abandon = () => {
    try {
      if (this.pid > 0) process.kill(this.pid, "SIGKILL");
    } catch {
      // It ended by itself.
    }
  };

  constructor() {
    symlinkSync(TOOL, join(this.folder, "systemctl"));
    symlinkSync(process.execPath, join(this.folder, "node"));
    process.once("exit", this.#abandon);
  }

  /**
   * None of the folders of the system, nor the one of Node.js, that can be one
   * of them: the true one may be there.
   */
  get env(): Record<string, string> {
    return {
      PATH: this.folder,
      FAKE_SYSTEMD: this.folder,
    };
  }

  /**
   * "absent" as in a container, "refusing" everything, "holding" what it
   * starts, or "idle" when it accepts and starts nothing.
   */
  set(state: "usual" | (typeof STATES)[number]): void {
    for (const other of STATES) {
      rmSync(join(this.folder, other), { force: true });
    }
    if (state !== "usual") writeFileSync(join(this.folder, state), "");
  }

  /** What every program that it starts receives. */
  give(env: NodeJS.ProcessEnv): void {
    writeFileSync(join(this.folder, "session.json"), JSON.stringify(env));
  }

  /** The user opens or closes a session on this computer. */
  user(action: "login" | "logout"): void {
    execFileSync(TOOL, ["--user", action], {
      env: { ...process.env, ...this.env },
    });
  }

  /** Even by a link to a file that is gone. */
  get isEnabled(): boolean {
    const links: string[] = JSON.parse(this.#read("enabled") || "[]");
    return links.some((path) => lstatSync(path, { throwIfNoEntry: false }));
  }

  /** What the program wrote: in the journal of the user, with the true one. */
  get log(): string {
    return this.#read("log");
  }

  get calls(): string {
    return this.#read("calls");
  }

  get pid(): number {
    return Number(this.#read("pid"));
  }

  #read(name: string): string {
    const file = join(this.folder, name);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  remove(): void {
    this.set("usual");
    this.user("logout");
    process.off("exit", this.#abandon);
    rmSync(this.folder, { recursive: true, force: true });
  }
}
