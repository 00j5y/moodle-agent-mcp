import { Problem } from "./problem.ts";

export const USER_AGENT = "moodle-agent-mcp";
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 5_000_000;
/** For a document, instead of a page. */
export const DOWNLOAD = { maxBytes: 50_000_000, timeoutMs: 25_000 };
const REDIRECTS = [301, 302, 303, 307, 308];
const LOOPBACK = ["127.0.0.1", "[::1]", "localhost"];

export interface Answer {
  status: number;
  /** Where a redirect leads. Never followed here: it could be another site. */
  location: string | null;
  setCookies: string[];
  /** Without its parameters. */
  contentType: string;
  /** Empty unless the status is 200. */
  body: Buffer;
}

export interface Options {
  cookie?: string;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  cancelled?: AbortSignal | undefined;
}

/** `https`, or this computer itself. Nothing is sent to other addresses. */
export function isSafe({ protocol, hostname }: URL): boolean {
  return (
    protocol === "https:" ||
    (protocol === "http:" && LOOPBACK.includes(hostname))
  );
}

/**
 * The only way out of the connector: one GET, without following redirects.
 * Throws only `Problem`s, which never quote the address.
 */
export async function get(
  url: URL,
  {
    cookie = "",
    timeoutMs = TIMEOUT_MS,
    maxBytes = MAX_BYTES,
    cancelled,
  }: Options = {},
): Promise<Answer> {
  if (!isSafe(url)) throw new Problem("insecureLink");
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(url, {
      redirect: "manual",
      headers: {
        "user-agent": USER_AGENT,
        // A connection kept from the last request may be closed at the other
        // end, unnoticed after a computer slept: Moodle would look down.
        connection: "close",
        ...(cookie && { cookie }),
      },
      signal: cancelled ? AbortSignal.any([cancelled, timeout]) : timeout,
    });
    const { status, headers } = response;
    if (status !== 200) await response.body?.cancel();
    return {
      status,
      location: REDIRECTS.includes(status) ? headers.get("location") : null,
      setCookies: headers.getSetCookie(),
      contentType: (headers.get("content-type") ?? "").replace(/\s*;.*/s, ""),
      body:
        status === 200 ? await readBody(response, maxBytes) : Buffer.alloc(0),
    };
  } catch (error) {
    throw error instanceof Problem ? error : networkProblem(error);
  }
}

async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) throw new Problem("tooBig");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Keeps the error code only: messages from `fetch` can quote the address. */
function networkProblem(error: unknown): Problem {
  if (!(error instanceof Error)) return new Problem("network");
  if (error.name === "TimeoutError") return new Problem("timeout");
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return new Problem(
    "network",
    typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "",
  );
}
