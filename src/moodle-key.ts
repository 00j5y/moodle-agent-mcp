import * as z from "zod";
import { get } from "./http.ts";
import { Problem } from "./problem.ts";
import type { MoodleSite } from "./site.ts";

/**
 * All that a Moodle key can be used for here. Moodle marks each of them as
 * only reading, and accepts them by GET.
 */
const READ_FUNCTIONS = ["core_webservice_get_site_info"] as const;
type ReadFunction = (typeof READ_FUNCTIONS)[number];

/** What Moodle answers instead of data. Its message can name the user. */
const refusal = z.object({ exception: z.string(), errorcode: z.string() });
const siteInfo = z.object({ userid: z.number(), sitename: z.string() });

/** The key itself, or the account it belongs to, opens nothing any more. */
const REFUSED = [
  "invalidtoken",
  "wsaccessusersuspended",
  "wsaccessuserdeleted",
  "wsaccessuserunconfirmed",
  "wsaccessuserexpired",
  "wsaccessusernologin",
  "usernotconfirmed",
  "passwordisexpired",
];

/** Asks Moodle who the key belongs to. Null when the key works. */
export async function checkKey(
  site: MoodleSite,
  token: string,
): Promise<Problem | null> {
  try {
    const answer = await callMoodle(
      site,
      token,
      "core_webservice_get_site_info",
    );
    if (!siteInfo.safeParse(answer).success) throw new Problem("notMoodle");
    return null;
  } catch (error) {
    return error instanceof Problem ? error : new Problem("unexpected");
  }
}

/** Throws before asking anything if this is not a function that only reads. */
export async function callMoodle(
  site: MoodleSite,
  token: string,
  name: ReadFunction,
): Promise<unknown> {
  if (!READ_FUNCTIONS.includes(name)) throw new Problem("unexpected");
  const url = site.page("/webservice/rest/server.php");
  url.searchParams.set("wstoken", token);
  url.searchParams.set("wsfunction", name);
  url.searchParams.set("moodlewsrestformat", "json");
  const { status, location, body } = await get(url);
  // The key is in the address: it must not follow a redirect.
  if (location !== null) throw new Problem("siteMoved");
  // Moodle's answer when the site does not offer this kind of access.
  if (status === 403) throw new Problem("serviceDisabled");
  if (status !== 200) throw new Problem("httpStatus", `${status}`);
  let answer: unknown;
  try {
    answer = JSON.parse(body.toString());
  } catch {
    throw new Problem("notMoodle");
  }
  const { success, data } = refusal.safeParse(answer);
  if (!success) return answer;
  if (REFUSED.includes(data.errorcode)) throw new Problem("keyRefused");
  // One code for an expired key, a service turned off or a forbidden address.
  if (data.errorcode === "accessexception") throw new Problem("keyBlocked");
  if (data.errorcode === "sitemaintenance") throw new Problem("maintenance");
  // Only a code: anything longer could hold more than that.
  const code = /^\w{1,40}$/.test(data.errorcode) ? data.errorcode : "";
  throw new Problem("moodleError", code === token ? "" : code);
}
