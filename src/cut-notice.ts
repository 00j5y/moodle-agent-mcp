import { createHash } from "node:crypto";
import type { Connections } from "./connections.ts";
import type { Destination } from "./destinations.ts";
import { sendInTime } from "./engine.ts";
import type { Messages } from "./messages.ts";
import { Problem } from "./problem.ts";
import type { QuietHours } from "./reminder-settings.ts";
import { quietUntil } from "./reminders.ts";
import type { TimeZone } from "./timezone.ts";

/**
 * Says once to each destination that the site ended the session: only the
 * user can sign in again. What did not leave is tried at the next pass, and
 * quiet hours delay it.
 */
export async function tellCut(
  connections: Connections,
  destinations: Destination[],
  messages: Messages,
  { quiet, zone }: { quiet: QuietHours | null; zone: TimeZone },
  signal: AbortSignal,
): Promise<void> {
  const { calendar, session } = await connections.vault.read();
  if (session?.health.problem?.code !== "sessionExpired") return;
  if (quietUntil(quiet, zone, Date.now()) !== null) return;
  const { signedInAt } = session;
  const id = createHash("sha256")
    .update(`cut ${session.site} ${signedInAt}`)
    .digest("hex");
  const message = {
    id,
    title: messages.sessionCutTitle,
    items: [],
    notes: [messages.sessionCutNote(calendar !== undefined)],
  };
  let failure: Problem | null = null;
  for (const destination of destinations) {
    if (signal.aborted) return;
    if (!(await connections.claimCut(signedInAt, destination.name))) continue;
    try {
      await sendInTime(destination, message);
    } catch (error) {
      failure ??= error instanceof Problem ? error : new Problem("sendFailed");
      await connections.toldCut(signedInAt, destination.name, false);
      continue;
    }
    await connections.toldCut(signedInAt, destination.name);
  }
  if (failure) throw failure;
}
