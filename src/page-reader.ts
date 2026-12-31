import { Apart } from "./apart.ts";
import type { Input, Kind, Output, PageAnswer } from "./moodle-pages.ts";
import { Problem } from "./problem.ts";
import type { MoodleSite } from "./site.ts";

/** Two pages can be needed for one answer. */
const TIMEOUT_MS = 8000;
/** A page is never larger, and only a part of it is kept. */
const MAX_ANSWER = 6_000_000;

const apart = new Apart(MAX_ANSWER);

/** What a page of the site, or an answer to its key, says. */
export async function readMoodle<K extends Kind>(
  kind: K,
  site: MoodleSite,
  input: Input<K>,
): Promise<Output<K>> {
  const request = JSON.stringify({ kind, site: site.url, input });
  const answer = await apart.read<PageAnswer<K>>("moodle", request, TIMEOUT_MS);
  if ("read" in answer) return answer.read;
  switch (answer.refused) {
    case "tooHeavy":
      throw new Problem("pageTooHeavy");
    case "damaged":
      throw new Problem("pageUnknown");
    default:
      throw new Problem(answer.refused);
  }
}
