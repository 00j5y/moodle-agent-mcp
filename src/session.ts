import { get, type Options } from "./http.ts";
import { Problem } from "./problem.ts";
import type { MoodleSite } from "./site.ts";
import type { Cookie } from "./vault.ts";

const MAX_REDIRECTS = 5;
/** Pages that sign people in, or lead to the service that does. */
const SIGN_IN = /^\/(login\/index\.php|auth\/)/;
/** Pages Moodle imposes before anything else, such as a new password. */
const REQUIRED_STEP =
  /^\/(login\/|user\/policy\.php|admin\/tool\/(policy|mfa)\/)/;

/**
 * The only cookie that is kept, and sent to Moodle. Any other one can belong
 * to the sign-on service, which can share the address of Moodle. A site can
 * add letters and digits to its name.
 */
export function isSessionCookie(name: string): boolean {
  return /^MoodleSession\w*$/.test(name);
}

/** Whether the browser sends a cookie of this domain to this host. */
export function reaches(domain: string, host: string): boolean {
  const wanted = domain.toLowerCase();
  return wanted.startsWith(".") ? `.${host}`.endsWith(wanted) : wanted === host;
}

/** Whether this page of the site is one that people see once signed in. */
export function isPastSignIn(site: MoodleSite, url: URL): boolean {
  const path = site.pathOf(url);
  return site.contains(url) && !SIGN_IN.test(path) && !REQUIRED_STEP.test(path);
}

/** The cookies of a session. Moodle can renew them with each answer. */
export class Jar {
  cookies: Cookie[];
  /** One taken away on a page can be given again on the next. */
  readonly names: ReadonlySet<string>;

  constructor(cookies: Cookie[]) {
    this.cookies = cookies;
    this.names = new Set(cookies.map(({ name }) => name));
  }
}

export interface Reply {
  /** Where Moodle leads instead of answering: not followed yet. */
  next: URL | null;
  contentType: string;
  body: Buffer;
}

/**
 * Asks Moodle for one page, signed in. The jar follows what Moodle does to
 * the cookies, even when it throws.
 */
export async function ask(
  site: MoodleSite,
  jar: Jar,
  url: URL,
  options: Pick<Options, "cancelled" | "maxBytes" | "timeoutMs"> = {},
): Promise<Reply> {
  const pairs = jar.cookies.map(({ name, value }) => `${name}=${value}`);
  const answer = await get(url, { ...options, cookie: pairs.join("; ") });
  jar.cookies = renew(site, jar, answer.setCookies);
  const { status, location, contentType, body } = answer;
  if (location !== null) {
    return { next: nextPage(site, url, location), contentType, body };
  }
  if (status !== 200) throw new Problem("httpStatus", `${status}`);
  return { next: null, contentType, body };
}

/** A light page that Moodle does not record as a visit of anything. */
export const QUIET_PAGE = "/user/preferences.php";

export interface Checked {
  cookies: Cookie[];
  problem: Problem | null;
  /** See `Session.timeout`. Absent when the page does not tell it. */
  timeout?: number;
}

/**
 * Opens one page, the dashboard by default, to see if the session still works,
 * which also keeps it alive. Returns the cookies to use from now on: Moodle can
 * renew them, even when something fails later.
 */
export async function checkSession(
  site: MoodleSite,
  cookies: Cookie[],
  cancelled?: AbortSignal,
  page = "/my/",
): Promise<Checked> {
  const jar = new Jar(cookies);
  try {
    let url = site.page(page);
    for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
      const { next, body } = await ask(site, jar, url, { cancelled });
      if (!next) {
        if (isForVisitors(body)) {
          throw new Problem("sessionExpired", FOR_VISITORS);
        }
        const timeout = timeoutIn(body);
        return {
          cookies: jar.cookies,
          problem: null,
          ...(timeout && { timeout }),
        };
      }
      url = next;
    }
    throw new Problem("tooManyRedirects");
  } catch (error) {
    const problem =
      error instanceof Problem ? error : new Problem("unexpected");
    return { cookies: jar.cookies, problem };
  }
}

/** The detail of an expired session on a site that visitors can look at. */
export const FOR_VISITORS = "visitor";
/** Its detail when the way to sign in is a page of Moodle itself. */
export const OWN_PAGE = "ownPage";

/** Never another site: the cookies would go with the request. */
function nextPage(site: MoodleSite, from: URL, location: string): URL {
  const next = URL.parse(location, from.href);
  if (!next) throw new Problem("siteMoved");
  if (!site.contains(next)) {
    // The same page elsewhere is a move; anything else is a sign-in page.
    const moved = next.pathname === from.pathname;
    throw new Problem(moved ? "siteMoved" : "sessionExpired");
  }
  const path = site.pathOf(next);
  if (SIGN_IN.test(path)) throw new Problem("sessionExpired", OWN_PAGE);
  if (REQUIRED_STEP.test(path)) throw new Problem("stepRequired");
  return next;
}

/** Every page tells its scripts how long a session lasts without a visit. */
function timeoutIn(body: Buffer): number {
  const found = /"sessiontimeout":"?(\d{1,9})/.exec(body.toString());
  return Number(found?.[1] ?? 0);
}

/** Some sites show the dashboard to visitors, with a link to sign in. */
export function isForVisitors(body: Buffer): boolean {
  const html = body.toString();
  return (
    html.includes("/login/index.php") && !html.includes("/login/logout.php")
  );
}

/** Only gives new values to the cookies it had at first. */
function renew(
  site: MoodleSite,
  { cookies, names }: Jar,
  setCookies: string[],
): Cookie[] {
  const renewed = new Map(cookies.map(({ name, value }) => [name, value]));
  for (const line of setCookies) {
    const [pair = "", ...attributes] = line.split(";");
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator).trim();
    if (!names.has(name)) continue;
    const attribute = new Map(
      attributes.map((text) => {
        const [key = "", value = ""] = text.split("=", 2);
        return [key.trim().toLowerCase(), value.trim()];
      }),
    );
    // With or without a dot in front, it means the same here.
    const domain = attribute.get("domain")?.replace(/^\.?/, ".");
    if (domain && domain !== "." && !reaches(domain, site.host)) continue;
    if (!site.covers(attribute.get("path") || "/")) continue;
    if (isOver(attribute)) renewed.delete(name);
    else renewed.set(name, pair.slice(separator + 1).trim());
  }
  return [...renewed].map(([name, value]) => ({ name, value }));
}

function isOver(attribute: Map<string, string>): boolean {
  const maxAge = attribute.get("max-age");
  if (maxAge) return Number(maxAge) <= 0;
  return Date.parse(attribute.get("expires") ?? "") <= Date.now();
}
