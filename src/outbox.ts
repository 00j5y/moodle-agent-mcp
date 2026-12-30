import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

/** Knows when an answer has really been given to the agent. */
export class Outbox extends StdioServerTransport {
  readonly #waiting = new Map<RequestId, () => void>();

  /** Never calls `run` if the answer to this request does not leave. */
  afterAnswer(id: RequestId, run: () => void): void {
    this.#waiting.set(id, run);
  }

  override async send(message: JSONRPCMessage): Promise<void> {
    await super.send(message);
    if ("method" in message || message.id === undefined) return;
    const run = this.#waiting.get(message.id);
    if (!run) return;
    this.#waiting.delete(message.id);
    // A closed pipe is only known afterwards.
    process.stdout.write("", (error) => {
      if (!error) run();
    });
  }
}
