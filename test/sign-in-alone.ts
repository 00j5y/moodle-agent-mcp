import { signIn } from "../src/sign-in.ts";
import { MoodleSite } from "../src/site.ts";

/** Signs in without the command, and says how it went. Never the session. */
const [, , address = "", folder = ""] = process.argv;

const started = Date.now();
const say = (text: string) =>
  console.info(`${text} after ${Math.round((Date.now() - started) / 1000)} s`);
try {
  const cookies = await signIn(
    new MoodleSite(address),
    folder,
    new AbortController().signal,
    {
      opened: () => say("window opened"),
      left: () => say("a profile stays"),
    },
    45_000,
  );
  say(`${cookies.length} session kept`);
} catch (error) {
  say(`${error}`);
  process.exitCode = 1;
}
