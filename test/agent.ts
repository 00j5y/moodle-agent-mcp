import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** A computer of its own for a test: an empty home folder. */
export class Home {
  readonly folder = mkdtempSync(join(tmpdir(), "moodle-agent-mcp-home-"));

  /** Enough for every system to put its data in this folder. */
  get env(): Record<string, string> {
    return {
      HOME: this.folder,
      USERPROFILE: this.folder,
      LOCALAPPDATA: join(this.folder, "local"),
      XDG_DATA_HOME: join(this.folder, "data"),
      APPDATA: join(this.folder, "settings"),
      XDG_CONFIG_HOME: join(this.folder, "settings"),
    };
  }

  remove(): void {
    rmSync(this.folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** An AI agent that has started the connector and talks to it. */
export class Agent {
  readonly #client: Client;
  /** Everything the connector wrote outside the protocol. */
  stderr = "";

  private constructor(client: Client) {
    this.#client = client;
  }

  static async start(
    env: Record<string, string>,
    mode: "legacy" | "auto" = "legacy",
  ): Promise<Agent> {
    const agent = new Agent(
      new Client(
        { name: "test", version: "1.0.0" },
        { versionNegotiation: { mode } },
      ),
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli],
      env,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => {
      agent.stderr += chunk;
    });
    await agent.#client.connect(transport);
    return agent;
  }

  get protocol(): string | undefined {
    return this.#client.getNegotiatedProtocolVersion();
  }

  async tools() {
    return (await this.#client.listTools()).tools;
  }

  async call(name: string, args: Record<string, unknown> = {}) {
    const { content, isError } = await this.#client.callTool({
      name,
      arguments: args,
    });
    const [first] = content;
    const text = first?.type === "text" ? first.text : "";
    return { text, isError: isError ?? false };
  }

  close(): Promise<void> {
    return this.#client.close();
  }
}
