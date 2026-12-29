import { createHash } from "node:crypto";
import { Problem } from "./problem.ts";

const DAY_MS = 86_400_000;
const LOOPBACK = ["127.0.0.1", "[::1]", "localhost"];
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 5_000_000;

/**
 * Moodle's calendar export link. It opens the user's calendar to anyone who
 * has it, so it stays in this object: nothing else can read or print it.
 */
export class CalendarLink {
  readonly #url: URL;
  /** Tells calendars apart in the local data, without giving the link away. */
  readonly id: string;
  /** "Next week" and "next month" exports drop dates that are still to come. */
  readonly dropsFutureDates: boolean;
  /**
   * How far ahead of a reading the export goes. Null when the link does not
   * say: whole weeks or months, or a period chosen by the site.
   */
  readonly lookaheadMs: number | null;

  constructor(link: string) {
    const url = URL.parse(link.trim());
    if (!url || url.username || url.password) throw new Problem("badLink");
    const local = LOOPBACK.includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
      throw new Problem("insecureLink");
    }
    url.hash = "";
    this.#url = url;

    // A new key for the same calendar must not look like a new calendar.
    const withoutKey = new URL(url);
    withoutKey.searchParams.delete("authtoken");
    withoutKey.searchParams.sort();
    this.id = createHash("sha256").update(withoutKey.href).digest("hex");
    const period = url.searchParams.get("preset_time") ?? "";
    this.dropsFutureDates = /^(week|month)next$/.test(period);
    this.lookaheadMs = period === "recentupcoming" ? 60 * DAY_MS : null;
  }

  /** Reads the calendar with a single GET. Throws only `Problem`s. */
  async download(timeoutMs = TIMEOUT_MS): Promise<string> {
    try {
      const response = await fetch(this.#url, {
        redirect: "manual",
        headers: { "user-agent": "moodle-agent-mcp" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        // A redirect could take the key to another site: never followed.
        throw response.status >= 300 && response.status < 400
          ? new Problem("redirected")
          : new Problem("httpStatus", `${response.status}`);
      }
      const text = await readText(response);
      // Moodle answers 200 even when it refuses the key.
      if (text.trim() === "Invalid authentication") {
        throw new Problem("linkRefused");
      }
      return text;
    } catch (error) {
      throw error instanceof Problem ? error : networkProblem(error);
    }
  }
}

async function readText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Problem("tooBig");
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    throw new Problem("notCalendar");
  }
}

/** Keeps the error code only: messages from `fetch` can quote the link. */
function networkProblem(error: unknown): Problem {
  if (!(error instanceof Error)) return new Problem("network");
  if (error.name === "TimeoutError") return new Problem("timeout");
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return new Problem(
    "network",
    typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "",
  );
}
