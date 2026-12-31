import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** The tests start our program hundreds of times: Node compiles it only once. */
const compiled = fileURLToPath(
  new URL("../node_modules/.cache/moodle-agent-mcp", import.meta.url),
);

/** The names in a folder. None when it has just been erased. */
export function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

/** A computer of its own for a test: an empty home folder. */
export class Home {
  readonly folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-home-"));

  /** Enough for every system to put its data in this folder. */
  env: NodeJS.ProcessEnv = {
    HOME: this.folder,
    USERPROFILE: this.folder,
    LOCALAPPDATA: join(this.folder, "local"),
    XDG_DATA_HOME: join(this.folder, "data"),
    APPDATA: join(this.folder, "settings"),
    XDG_CONFIG_HOME: join(this.folder, "settings"),
    NODE_COMPILE_CACHE: compiled,
    // Without one, Linux looks for programs in its usual folders: the keyring
    // and the systemd found there would be those of whoever runs the tests.
    ...(process.platform === "linux" && { PATH: "/nowhere" }),
  };

  /** Runs a command that must work. Returns what it says. */
  async run(args: string[], input = "", env = {}): Promise<string> {
    const { code, output } = await this.try(args, { input, env });
    assert.equal(code, 0, output);
    return output;
  }

  /** Runs a command that must fail. Returns what it says. */
  async fail(args: string[], input = "", env = {}): Promise<string> {
    const { code, output } = await this.try(args, { input, env });
    assert.equal(code, 1, output);
    return output;
  }

  /** Asks a tool, like an agent that has just been opened. */
  async ask(tool: string, env = {}): Promise<string> {
    const agent = await Agent.start({ ...this.env, ...env });
    try {
      return (await agent.call(tool)).text;
    } finally {
      await agent.close();
    }
  }

  /** Runs one of our commands, as in a terminal but without a keyboard. */
  async try(
    args: string[],
    { input = "", env = {} }: { input?: string; env?: NodeJS.ProcessEnv } = {},
  ): Promise<{ code: number; output: string }> {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...this.env, ...env },
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (text) => {
        output += text;
      });
    }
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const [code] = await once(child, "close");
    return { code, output };
  }

  /**
   * The path of everything in it. Our programs and the browser may be running:
   * a folder erased during the search is no failure. It is one for Node.js,
   * with the `recursive` option.
   */
  paths(): string[] {
    const paths: string[] = [];
    const folders = [this.folder];
    // Those found on the way are searched in turn.
    for (const folder of folders) {
      for (const name of namesIn(folder)) {
        const path = join(folder, name);
        paths.push(path);
        if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
          folders.push(path);
        }
      }
    }
    return paths;
  }

  /** The path of every file in it, without those erased during the search. */
  files(): string[] {
    return this.paths().filter((path) =>
      statSync(path, { throwIfNoEntry: false })?.isFile(),
    );
  }

  /** The path of the file with this name. Empty when there is none. */
  file(name: string): string {
    return this.files().find((path) => path.endsWith(name)) ?? "";
  }

  /**
   * Whether nothing is kept, not even a key. The file itself stays: other
   * programs may be waiting for their turn.
   */
  isVaultEmpty(): boolean {
    const db = new DatabaseSync(this.file("vault.db"));
    try {
      const row = db.prepare("SELECT count(*) AS rows FROM vault").get();
      return row?.rows === 0 && this.file("vault.key") === "";
    } finally {
      db.close();
    }
  }

  remove(): void {
    rmSync(this.folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** An AI agent that has started the connector and talks to it. */
export class Agent {
  readonly #client: Client;
  /** The number of the connector's program. */
  readonly pid: number;
  /** Everything the connector wrote outside the protocol. */
  stderr = "";

  private constructor(client: Client, pid: number) {
    this.#client = client;
    this.pid = pid;
  }

  static async start(
    env: NodeJS.ProcessEnv,
    mode: "legacy" | "auto" = "legacy",
    name = "test",
  ): Promise<Agent> {
    const client = new Client(
      { name, version: "1.0.0" },
      { versionNegotiation: { mode } },
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli],
      env: env as Record<string, string>,
      stderr: "pipe",
    });
    let stderr = "";
    let write = (chunk: unknown) => {
      stderr += chunk;
    };
    transport.stderr?.on("data", (chunk) => write(chunk));
    await client.connect(transport);
    const agent = new Agent(client, transport.pid ?? 0);
    agent.stderr = stderr;
    write = (chunk) => {
      agent.stderr += chunk;
    };
    return agent;
  }

  get protocol(): string | undefined {
    return this.#client.getNegotiatedProtocolVersion();
  }

  /** How long the connector takes to answer when it has nothing to do. */
  async ping(): Promise<number> {
    const started = performance.now();
    await this.#client.ping();
    return performance.now() - started;
  }

  async tools() {
    return (await this.#client.listTools()).tools;
  }

  async call(name: string, args: Record<string, unknown> = {}) {
    const { content, isError } = await this.#client.callTool({
      name,
      arguments: args,
    });
    const texts = content.map((block) =>
      block.type === "text" ? block.text : "",
    );
    return { text: texts.join("\n"), isError: isError ?? false };
  }

  close(): Promise<void> {
    return this.#client.close();
  }
}
