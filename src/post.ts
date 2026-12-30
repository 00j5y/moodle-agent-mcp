import * as z from "zod";
import { isUnproven, networkCode, USER_AGENT } from "./http.ts";
import { Problem, type ProblemCode } from "./problem.ts";
import type { ServiceName } from "./reminder-settings.ts";

/** Reminders are never posted anywhere else. */
const HOSTS = {
  discord: "discord.com",
  slack: "hooks.slack.com",
  telegram: "api.telegram.org",
  whatsapp: "graph.facebook.com",
  openbot: "hooks.openbot.run",
} satisfies Partial<Record<ServiceName, string>>;
type PostedTo = keyof typeof HOSTS;

/** Answers are a few words long. */
const MAX_BYTES = 100_000;

/** The one way to write a date in a header, always in GMT. */
const HTTP_DATE =
  /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

const waiting = z.object({
  retry_after: z.number().optional().catch(undefined),
  parameters: z.object({ retry_after: z.number() }).optional().catch(undefined),
});

export interface Reply {
  isOk: boolean;
  status: number;
  text: string;
  /** Null when it is not JSON. */
  json: unknown;
  /** How long the service asks to be left alone. */
  waitMs: number;
}

/**
 * Sends one message to a service, without following redirects. No `Problem`
 * quotes the address: it often holds a secret.
 */
export async function post(
  service: PostedTo,
  path: string,
  body: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
): Promise<Reply> {
  try {
    const response = await fetch(`https://${HOSTS[service]}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "user-agent": USER_AGENT,
        "content-type": "application/json",
        // One left open may be closed at the other end, unnoticed.
        connection: "close",
        ...headers,
      },
      body,
      signal,
    });
    const text = await readStart(response);
    const { ok, status } = response;
    const json = parse(text);
    if (status >= 300 && status < 400) {
      throw new Problem("serviceRedirected", service);
    }
    return { isOk: ok, status, text, json, waitMs: waitAsked(response, json) };
  } catch (error) {
    if (error instanceof Problem) throw error;
    if (signal.aborted) throw new Problem("sendTimeout", service);
    const code = networkCode(error);
    throw new Problem(
      isUnproven(code) ? "serviceNotProven" : "serviceUnreachable",
      `${service} ${code}`.trim(),
    );
  }
}

/** What refuses the message: the service for now, or else what `code` says. */
export function refusal(
  service: PostedTo,
  { status, waitMs }: Reply,
  code: ProblemCode,
): Problem {
  const detail = `${service} ${status}`;
  if (status === 429) return new Problem("destinationBusy", detail, waitMs);
  if (status >= 500) return new Problem("serviceFailed", detail, waitMs);
  return new Problem(code, detail);
}

/** The rest is of no use, and the message may already have been accepted. */
async function readStart(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_BYTES) break;
  }
  return Buffer.concat(chunks).toString("utf8", 0, MAX_BYTES);
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** In milliseconds, from the header or the answer. 0 when it does not say. */
function waitAsked({ headers }: Response, json: unknown): number {
  const { data } = waiting.safeParse(json);
  const waits = [
    headerWait(headers.get("retry-after") ?? ""),
    (data?.retry_after ?? 0) * 1000,
    (data?.parameters?.retry_after ?? 0) * 1000,
  ];
  return Math.ceil(Math.max(0, ...waits.filter(Number.isFinite)));
}

/** Seconds or a date, never both: `Date.parse` reads "45" as a year. */
function headerWait(header: string): number {
  if (/^\d+(\.\d+)?$/.test(header)) return Number(header) * 1000;
  return HTTP_DATE.test(header) ? Date.parse(header) - Date.now() : 0;
}
