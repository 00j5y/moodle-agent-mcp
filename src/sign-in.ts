import { Browser, type BrowserCookie } from "./browser.ts";
import { Problem } from "./problem.ts";
import { checkSession, isKept, isPastSignIn } from "./session.ts";
import type { MoodleSite } from "./site.ts";
import type { Cookie } from "./vault.ts";

const TIMEOUT_MS = 10 * 60_000;

/**
 * Lets the user sign in to Moodle in a real browser window, on the pages of
 * their institution, then keeps the cookies of the Moodle site only. What they
 * type there is never read.
 */
export async function signIn(
  site: MoodleSite,
  folder: string,
  cancelled: AbortSignal,
  opened: () => void,
  timeoutMs = TIMEOUT_MS,
): Promise<Cookie[]> {
  const over = AbortSignal.any([cancelled, AbortSignal.timeout(timeoutMs)]);
  const stop = () => {
    throw new Problem(cancelled.aborted ? "cancelled" : "signInTimeout");
  };
  const browser = await Browser.open(folder, site.page("/login/index.php"));
  try {
    opened();
    let tried = "";
    for (;;) {
      if (over.aborted) stop();
      if (browser.isClosed) throw new Problem("signInClosed");
      const seen = browser.changes;
      const page = browser.pages().find(({ url }) => isPastSignIn(site, url));
      const cookies = page ? await siteCookies(browser, page, site) : [];
      // One check for each page and session, not for each event.
      const attempt = JSON.stringify([page?.url, cookies]);
      if (hasSession(cookies) && attempt !== tried) {
        tried = attempt;
        const checked = await checkSession(site, cookies, over);
        if (!checked.problem) return checked.cookies;
        if (over.aborted) stop();
        // A visitor, or somebody with one more step to go through.
        const { code } = checked.problem;
        if (code !== "sessionExpired" && code !== "stepRequired") {
          throw checked.problem;
        }
      }
      await browser.changed(seen, over).catch(stop);
    }
  } finally {
    await browser.close();
  }
}

async function siteCookies(
  browser: Browser,
  page: ReturnType<Browser["pages"]>[number],
  site: MoodleSite,
): Promise<Cookie[]> {
  try {
    return ownCookies(await browser.cookiesFor(page, site.page("/my/")), site);
  } catch {
    return []; // The page went away meanwhile: the loop sees what is next.
  }
}

/** Not those of a wider domain, shared with the sign-on service. */
export function ownCookies(
  cookies: BrowserCookie[],
  site: MoodleSite,
): Cookie[] {
  return cookies
    .filter(
      ({ name, domain }) =>
        domain.replace(/^\./, "") === site.host && isKept(name),
    )
    .map(({ name, value }) => ({ name, value }));
}

function hasSession(cookies: Cookie[]): boolean {
  return cookies.some(({ name }) => name.startsWith("MoodleSession"));
}
