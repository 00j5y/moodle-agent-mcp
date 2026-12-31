import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const STATES = [
  "locked",
  "absent",
  "forgetful",
  "slow",
  "unreadable",
  "closing",
  "taken",
  "asking",
] as const;

/** A keyring for one test, on Linux. The other systems cannot be fooled. */
export class Keyring {
  readonly folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-keyring-"));

  constructor() {
    const tool = fileURLToPath(new URL("secret-tool.ts", import.meta.url));
    symlinkSync(tool, join(this.folder, "secret-tool"));
    symlinkSync(process.execPath, join(this.folder, "node"));
  }

  /**
   * None of the folders of the system, nor the one of Node.js, that can be one
   * of them: the true one may be there.
   */
  get env(): Record<string, string> {
    return {
      PATH: this.folder,
      FAKE_KEYRING: this.folder,
    };
  }

  /**
   * "locked" as by its user, "absent" as on a server, "forgetful" when it keeps
   * nothing, "slow" to erase, "unreadable" when it only gives nothing back,
   * "closing" when it locks after a write, "taken" when somebody else writes
   * there at the same time, or "asking" while its user has a question to answer
   * before it gives anything back.
   */
  set(state: "open" | (typeof STATES)[number]): void {
    for (const other of STATES) {
      rmSync(join(this.folder, other), { force: true });
    }
    if (state !== "open") writeFileSync(join(this.folder, state), "");
  }

  get entries(): Record<string, string> {
    const file = join(this.folder, "entries.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }

  /** The arguments of every call: any program can read them. */
  get calls(): string {
    return readFileSync(join(this.folder, "calls"), "utf8");
  }

  remove(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}
