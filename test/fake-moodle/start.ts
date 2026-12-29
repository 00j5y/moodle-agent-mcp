import { startFakeMoodle } from "./server.ts";

const moodle = await startFakeMoodle({
  port: Number(process.argv[2] ?? 0),
});
console.log(`Fake Moodle, local only, invented data. Ctrl+C to stop.
Site:     ${moodle.url}/my/
Calendar: ${moodle.calendarUrl}
Sign in:  ${moodle.credentials.username} / ${moodle.credentials.password}`);
