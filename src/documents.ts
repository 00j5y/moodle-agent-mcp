import { Apart } from "./apart.ts";
import type { Extraction } from "./document-text.ts";
import type { Format } from "./formats.ts";

/** Longer than what the program gives itself to answer with what it has. */
const TIMEOUT_MS = 20_000;
const MAX_ANSWER = 20_000_000;

const apart = new Apart(MAX_ANSWER);

/** The text of a document. `Apart` tells what its reader can still do. */
export function extractText(
  data: Uint8Array,
  format: Format,
  timeoutMs = TIMEOUT_MS,
): Promise<Extraction> {
  return apart.read<Extraction>(format, data, timeoutMs);
}
