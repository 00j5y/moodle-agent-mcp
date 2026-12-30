import { appendFileSync } from "node:fs";
import { Inbox, pass } from "./reminders.ts";

/** Sends what is due, and is stopped before it could note it. */
const [, , file = "", calendarUrl = "", now = "", sent = ""] = process.argv;

const inbox = new Inbox();
inbox.act = () => {
  appendFileSync(sent, "sent\n");
  process.kill(process.pid, "SIGKILL");
  // Not at once on every system.
  return new Promise(() => {});
};
await pass({ file, calendarUrl, now: () => Number(now) }, [inbox]);
