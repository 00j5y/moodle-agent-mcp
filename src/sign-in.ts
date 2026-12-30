import { setTimeout as sleep } from "node:timers/promises";
import { Browser, type BrowserCookie, type LeftBehind } from "./browser.ts";
import { Problem } from "./problem.ts";
import {
  checkSession,
  FOR_VISITORS,
  isPastSignIn,
  isSessionCookie,
  reaches,
} from "./session.ts";
import type { MoodleSite } from "./site.ts";
import type { Cookie } from "./vault.ts";

const TIMEOUT_MS = 10 * 60_000;
/** Enough for a page that is loading to change the session once more. */
const SETTLE_MS = 2_000;

/** What happens meanwhile, for the user. */
export interface Progress extends LeftBehind {
  opened(): void;
  /** Saves the session, without waiting for the end of the browser. */
  accepted?(cookies: Cookie[]): Promise<void>;
}

/**
 * Lets the user sign in to Moodle in a real browser window, on the pages of
 * their institution, then keeps the session cookie of Moodle only. What they
 * type there is never read.
 */
export async function signIn(
  site: MoodleSite,
  folder: string,
  cancelled: AbortSignal,
  progress: Progress,
  timeoutMs = TIMEOUT_MS,
): Promise<Cookie[]> {
  const over = AbortSignal.any([cancelled, AbortSignal.timeout(timeoutMs)]);
  const stop = () => {
    throw new Problem(cancelled.aborted ? "cancelled" : "signInTimeout");
  };
  const start = site.page("/login/index.php");
  const browser = await Browser.open(folder, start, progress);
  try {
    progress.opened();
    let tried = "";
    let refusals = 0;
    for (;;) {
      if (over.aborted) stop();
      if (browser.isClosed) throw new Problem("signInClosed");
      const seen = browser.changes;
      const page = browser.pages().find(({ url }) => isPastSignIn(site, url));
      const cookies = page ? await siteCookies(browser, page, site) : [];
      // One check for each page and session, not for each event.
      const attempt = JSON.stringify([page?.url, cookies]);
      if (page && cookies.length > 0 && attempt !== tried) {
        tried = attempt;
        const { accepted, problems } = await tryEach(site, cookies, over);
        if (accepted) {
          // Nothing that happens to the browser from now on can lose it.
          browser.close().catch(() => {});
          await progress.accepted?.(accepted);
          return accepted;
        }
        if (over.aborted) stop();
        // A visitor, or somebody with one more step to go through.
        const failure = problems.find(
          ({ code }) => code !== "sessionExpired" && code !== "stepRequired",
        );
        if (failure) throw failure;
        // The window shows what this session is sent away from.
        if (isDashboard(site, page.url) && problems.every(isSentAway)) {
          refusals += 1;
          if (refusals > 1) throw new Problem("cookieNotEnough");
          tried = "";
          await sleep(SETTLE_MS, null, { signal: over }).catch(stop);
          continue;
        }
      }
      await browser.changed(seen, over).catch(stop);
    }
  } finally {
    await browser.close();
  }
}

/**
 * Each one alone: there can be one of Moodle and one of a wider domain, that
 * another site gave. Only the one that opens the dashboard is kept.
 */
export async function tryEach(
  site: MoodleSite,
  cookies: Cookie[],
  over: AbortSignal,
) {
  const problems: Problem[] = [];
  for (const cookie of cookies) {
    const checked = await checkSession(site, [cookie], over);
    if (!checked.problem) return { accepted: checked.cookies, problems };
    problems.push(checked.problem);
  }
  return { accepted: null, problems };
}

function isDashboard(site: MoodleSite, url: URL): boolean {
  return /^\/my\/(index\.php)?$/.test(site.pathOf(url));
}

function isSentAway({ code, detail }: Problem): boolean {
  return code === "sessionExpired" && detail !== FOR_VISITORS;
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

/** The sessions the browser would send to Moodle, and no other cookie. */
export function ownCookies(
  cookies: BrowserCookie[],
  site: MoodleSite,
): Cookie[] {
  return cookies
    .filter(
      ({ name, domain }) => isSessionCookie(name) && reaches(domain, site.host),
    )
    .map(({ name, value }) => ({ name, value }));
}
