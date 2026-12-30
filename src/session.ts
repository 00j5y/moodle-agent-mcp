import { get } from "./http.ts";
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

/**
 * Opens the dashboard to see if the session still works. Returns the cookies
 * to use from now on: Moodle can renew them, even when something fails later.
 */
export async function checkSession(
  site: MoodleSite,
  cookies: Cookie[],
  cancelled?: AbortSignal,
): Promise<{ cookies: Cookie[]; problem: Problem | null }> {
  const known = new Set(cookies.map(({ name }) => name));
  let current = cookies;
  try {
    let url = site.page("/my/");
    for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
      const header = current.map(({ name, value }) => `${name}=${value}`);
      const answer = await get(url, { cookie: header.join("; "), cancelled });
      current = renew(site, current, answer.setCookies, known);
      if (answer.location === null) {
        if (answer.status !== 200) {
          throw new Problem("httpStatus", `${answer.status}`);
        }
        if (isForVisitors(answer.body)) {
          throw new Problem("sessionExpired", FOR_VISITORS);
        }
        return { cookies: current, problem: null };
      }
      url = nextPage(site, url, answer.location);
    }
    throw new Problem("tooManyRedirects");
  } catch (error) {
    const problem =
      error instanceof Problem ? error : new Problem("unexpected");
    return { cookies: current, problem };
  }
}

/** The detail of an expired session on a site that visitors can look at. */
export const FOR_VISITORS = "visitor";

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
  if (SIGN_IN.test(path)) throw new Problem("sessionExpired");
  if (REQUIRED_STEP.test(path)) throw new Problem("stepRequired");
  return next;
}

/** Some sites show the dashboard to visitors, with a link to sign in. */
function isForVisitors(body: Buffer): boolean {
  const html = body.toString();
  return (
    html.includes("/login/index.php") && !html.includes("/login/logout.php")
  );
}

/** Only gives new values to the cookies it had at first. */
function renew(
  site: MoodleSite,
  cookies: Cookie[],
  setCookies: string[],
  known: Set<string>,
): Cookie[] {
  const renewed = new Map(cookies.map(({ name, value }) => [name, value]));
  for (const line of setCookies) {
    const [pair = "", ...attributes] = line.split(";");
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator).trim();
    if (!known.has(name)) continue;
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
