import assert from "node:assert/strict";
import { test } from "node:test";
import { Outbox } from "../src/outbox.ts";

test("an answer refused after it was written does not count as given", async (t) => {
  // On Windows, a closed pipe is only known once the writing is over.
  let refusal: Error | null = null;
  const write = (_text: string, done?: (error: Error | null) => void) => {
    done?.(refusal);
    return true;
  };
  const given: number[] = [];
  const outbox = new Outbox();
  const answer = async (id: number) => {
    outbox.afterAnswer(id, () => given.push(id));
    const { mock } = t.mock.method(process.stdout, "write", write);
    try {
      await outbox.send({ jsonrpc: "2.0", id, result: {} });
    } finally {
      mock.restore();
    }
  };
  await answer(1);
  refusal = new Error("closed");
  await answer(2);
  assert.deepEqual(given, [1]);
});
