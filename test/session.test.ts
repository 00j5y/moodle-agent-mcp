import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import type { BrowserCookie } from "../src/browser.ts";
import { callMoodle, checkKey } from "../src/moodle-key.ts";
import type { ProblemCode } from "../src/problem.ts";
import { checkSession, isPastSignIn, isSessionCookie } from "../src/session.ts";
import { ownCookies, tryEach } from "../src/sign-in.ts";
import { MoodleSite } from "../src/site.ts";
import type { Cookie } from "../src/vault.ts";
import { Browser } from "./fake-moodle/browser.ts";
import {
  type FakeMoodle,
  type Fault,
  startFakeMoodle,
} from "./fake-moodle/server.ts";

const DASHBOARD = "/moodle/my/";
const REST = "/moodle/webservice/rest/server.php";

let moodle: FakeMoodle;
let site: MoodleSite;
/** Another site. Nothing must ever reach it. */
let elsewhere: Server;
let elsewhereUrl: string;
let reachedElsewhere: number;

beforeEach(async () => {
  moodle = await startFakeMoodle();
  site = new MoodleSite(moodle.url);
  reachedElsewhere = 0;
  elsewhere = createServer((_req, res) => {
    reachedElsewhere += 1;
    res.end();
  }).listen(0, "127.0.0.1");
  await once(elsewhere, "listening");
  const { port } = elsewhere.address() as AddressInfo;
  elsewhereUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  assert.equal(reachedElsewhere, 0, "a request went to another site");
  elsewhere.close();
  await moodle.close();
});

async function signedIn(): Promise<Cookie[]> {
  const browser = new Browser();
  await browser.signIn(moodle);
  moodle.requests.length = 0;
  const value = browser.cookies.get("MoodleSession") ?? "";
  return [{ name: "MoodleSession", value }];
}

test("a session that works is told so, with one request", async () => {
  const cookies = await signedIn();
  const checked = await checkSession(site, cookies);
  assert.deepEqual(checked, { cookies, problem: null });
  assert.deepEqual(
    moodle.requests.map(({ method, path }) => [method, path]),
    [["GET", DASHBOARD]],
  );
});

test("a session renewed by Moodle is kept, even when a failure follows", async () => {
  moodle.renewSessions = true;
  const first = await signedIn();
  const second = await checkSession(site, first);
  assert.equal(second.problem, null);
  assert.notDeepEqual(second.cookies, first);
  const third = await checkSession(site, second.cookies);
  assert.equal(third.problem, null, "the renewed session works");

  const setCookie = "MoodleSession=renewed; Path=/moodle/";
  moodle.addFault({
    path: DASHBOARD,
    status: 503,
    headers: { "set-cookie": setCookie },
  });
  const { cookies, problem } = await checkSession(site, third.cookies);
  assert.equal(problem?.code, "httpStatus");
  assert.deepEqual(cookies, [{ name: "MoodleSession", value: "renewed" }]);
});

test("only takes a new session, when Moodle gives it to its whole site", async () => {
  const cookies = await signedIn();
  const [{ value: old = "" } = {}] = cookies;
  const after = async (...lines: string[]) => {
    moodle.addFault({
      path: DASHBOARD,
      status: 200,
      headers: { "set-cookie": lines },
    });
    const checked = await checkSession(site, cookies);
    assert.equal(checked.problem, null);
    moodle.clearFaults();
    return checked.cookies;
  };
  const session = (value: string) => [{ name: "MoodleSession", value }];
  for (const [attributes, value] of [
    ["", "new"],
    ["; path=/moodle", "new"],
    ["; Domain=127.0.0.1; Path=/", "new"],
    ["; Domain=.example.org", old],
    ["; Path=/moodle/course/", old],
  ] as const) {
    assert.deepEqual(
      await after(`MoodleSession=new${attributes}`),
      session(value),
      attributes,
    );
  }
  assert.deepEqual(await after("MoodleSession=; Max-Age=0"), []);
  assert.deepEqual(
    await after("MoodleSession=1; Expires=Thu, 01 Jan 1970 00:00:01 GMT"),
    [],
  );
  // Whoever gives them: nothing says that they are for Moodle.
  assert.deepEqual(
    await after("lang=fr", "TGC=1; Path=/", "JSESSIONID=1", "=1", "nothing"),
    session(old),
  );
});

test("a session taken away on one page and given on the next is kept", async () => {
  const cookies = await signedIn();
  moodle.addFault({
    path: DASHBOARD,
    status: 303,
    headers: {
      location: `${moodle.url}/course/view.php?id=2`,
      "set-cookie": "MoodleSession=deleted; Max-Age=0; Path=/moodle/",
    },
  });
  moodle.addFault({
    path: "/moodle/course/view.php",
    status: 200,
    headers: { "set-cookie": "MoodleSession=new; Path=/moodle/" },
  });
  const checked = await checkSession(site, cookies);
  assert.deepEqual(checked, {
    cookies: [{ name: "MoodleSession", value: "new" }],
    problem: null,
  });
});

test("tells an expired session from a site that fails", async () => {
  const cookies = await signedIn();
  const told = async (code: ProblemCode, detail?: string) => {
    const checked = await checkSession(site, cookies);
    assert.equal(checked.problem?.code, code);
    if (detail !== undefined) assert.equal(checked.problem.detail, detail);
    assert.deepEqual(checked.cookies, cookies, "the session is kept as it was");
    moodle.clearFaults();
  };
  const redirect = (location: string): Fault => ({
    path: DASHBOARD,
    status: 303,
    headers: { location },
  });
  moodle.addFault({ path: DASHBOARD, status: 503 });
  await told("httpStatus", "503");
  moodle.addFault({ path: DASHBOARD, drop: "before" });
  await told("network");
  moodle.addFault({ path: DASHBOARD, drop: "midway" });
  await told("network");
  moodle.addFault(redirect(DASHBOARD));
  await told("tooManyRedirects");
  moodle.addFault(redirect(`${moodle.url}/user/policy.php`));
  await told("stepRequired");
  moodle.addFault(redirect(`${moodle.url}/login/change_password.php`));
  await told("stepRequired");
  moodle.addFault(redirect("http://["));
  await told("siteMoved");

  // The sign-on service still knows the user: it is not even asked.
  moodle.expireSessions();
  moodle.requests.length = 0;
  await told("sessionExpired");
  moodle.openToVisitors = true;
  await told("sessionExpired");
  assert.deepEqual(
    [...new Set(moodle.requests.map(({ path }) => path))],
    [DASHBOARD],
  );
});

test("never follows Moodle to another site", async () => {
  const cookies = await signedIn();
  for (const [location, code] of [
    [`${elsewhereUrl}${DASHBOARD}`, "siteMoved"],
    [`${elsewhereUrl}/cas/login?service=x`, "sessionExpired"],
    [`//${new URL(elsewhereUrl).host}/`, "sessionExpired"],
    [`${new URL(moodle.url).origin}/other/`, "sessionExpired"],
    [`${new URL(moodle.url).origin}/moodle-other/`, "sessionExpired"],
    [`${moodle.url}/../other/`, "sessionExpired"],
  ] as const) {
    moodle.requests.length = 0;
    moodle.addFault({ path: DASHBOARD, status: 302, headers: { location } });
    const { problem } = await checkSession(site, cookies);
    assert.equal(problem?.code, code, location);
    assert.equal(moodle.requests.length, 1, location);
    moodle.clearFaults();
  }
  moodle.addFault({
    path: REST,
    status: 302,
    headers: { location: `${elsewhereUrl}${REST}` },
  });
  assert.equal((await checkKey(site, moodle.key))?.code, "siteMoved");
});

test("a Moodle key is checked with one read", async () => {
  assert.equal(await checkKey(site, moodle.key), null);
  assert.deepEqual(
    moodle.requests.map(({ method, path, params }) => [method, path, params]),
    [["GET", REST, ["wstoken", "wsfunction", "moodlewsrestformat"]]],
  );
});

test("a Moodle key is used for nothing else than reading", async () => {
  for (const name of ["core_message_send_instant_messages", "", "toString"]) {
    const call = callMoodle(site, moodle.key, name as never);
    await assert.rejects(call, { code: "unexpected" });
  }
  assert.deepEqual(moodle.requests, []);
});

test("tells apart a refused key, a closed service and a site that fails", async () => {
  const told = async (code: ProblemCode, detail = "", key = moodle.key) => {
    const problem = await checkKey(site, key);
    assert.deepEqual([problem?.code, problem?.detail], [code, detail]);
    moodle.clearFaults();
  };
  const answer = (body: object | string): Fault => ({
    path: REST,
    status: 200,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const refusal = (errorcode: string) =>
    answer({ exception: "e", errorcode, message: "Refused for demo" });

  await told("keyRefused", "", "0".repeat(32));
  moodle.addFault(refusal("wsaccessuserexpired"));
  await told("keyRefused");
  moodle.keyAccess = "blocked";
  await told("keyBlocked");
  moodle.keyAccess = "off";
  await told("serviceDisabled");
  moodle.keyAccess = "on";
  moodle.addFault(refusal("sitemaintenance"));
  await told("maintenance");
  moodle.addFault({ path: REST, status: 503 });
  await told("httpStatus", "503");
  moodle.addFault({ path: REST, drop: "before" });
  await told("network", "UND_ERR_SOCKET");
  moodle.addFault(refusal("dmlreadexception"));
  await told("moodleError", "dmlreadexception");
  // Never what looks like more than a code.
  moodle.addFault(refusal("Refused for demo"));
  await told("moodleError");
  moodle.addFault(refusal(moodle.key));
  await told("moodleError");
  for (const body of ["<html>", "", "null", "[]", { sitename: "Fake" }]) {
    moodle.addFault(answer(body));
    await told("notMoodle");
  }
});

test("finds the site behind the address of a well-known page", () => {
  for (const page of [
    "",
    "/",
    "/my/",
    "/my/courses.php",
    "/login/index.php",
    "/course/view.php?id=2#top",
    "/calendar/export.php",
  ]) {
    const { url } = new MoodleSite(` https://moodle.example.org/moodle${page}`);
    assert.equal(url, "https://moodle.example.org/moodle", page);
  }
  assert.equal(
    new MoodleSite("https://moodle.example.org:8443/my/").url,
    "https://moodle.example.org:8443",
  );
  const refused = (address: string, code: ProblemCode) =>
    assert.throws(() => new MoodleSite(address), { code });
  refused("moodle.example.org", "badSite");
  refused("https://me:secret@moodle.example.org", "badSite");
  refused("http://moodle.example.org", "insecureSite");
  refused("ftp://moodle.example.org", "insecureSite");
});

test("knows which pages come after the sign-in", () => {
  const past = (address: string) => isPastSignIn(site, new URL(address));
  for (const page of ["/my/", "/", "/course/view.php?id=2"]) {
    assert.equal(past(moodle.url + page), true, page);
  }
  for (const page of [
    "/login/index.php",
    "/login/change_password.php",
    "/auth/saml2/login.php",
    "/user/policy.php",
    "/admin/tool/mfa/auth.php",
  ]) {
    assert.equal(past(moodle.url + page), false, page);
  }
  assert.equal(past(`${elsewhereUrl}/moodle/my/`), false);
  assert.equal(past(`${new URL(moodle.url).origin}/cas/login`), false);
});

test("keeps the session cookie of Moodle, and no other", () => {
  for (const name of ["MoodleSession", "MoodleSessionabc", "MoodleSession2"]) {
    assert.equal(isSessionCookie(name), true, name);
  }
  for (const name of [
    "lang",
    "SERVERID",
    "JSESSIONID",
    "AUTHSSO",
    "TGC",
    "CASTGC",
    "MOODLEID1_",
    "SimpleSAMLAuthToken",
    "OtherMoodleSession",
    "MoodleSession-sso",
    "moodlesession",
    "",
  ]) {
    assert.equal(isSessionCookie(name), false, name);
  }
});

test("tries the sessions one at a time, and keeps the one that works", async () => {
  const [good] = await signedIn();
  assert.ok(good);
  const other = { name: "MoodleSessionOther", value: "of another site" };
  const { signal } = new AbortController();
  // A browser gives them in no order.
  for (const [cookies, checks] of [
    [[good, other], 1],
    [[other, good], 2],
  ] as const) {
    moodle.requests.length = 0;
    const { accepted } = await tryEach(site, [...cookies], signal);
    assert.deepEqual(accepted, [good]);
    assert.equal(moodle.requests.length, checks);
    assert.ok(moodle.requests.every((request) => request.cookies.length === 1));
  }
  const { accepted, problems } = await tryEach(site, [other], signal);
  assert.equal(accepted, null);
  assert.deepEqual(
    problems.map(({ code }) => code),
    ["sessionExpired"],
  );
});

test("takes from the browser the sessions sent to Moodle only", () => {
  const cookie = (domain: string, name = "MoodleSession") => ({
    name,
    value: domain,
    domain,
  });
  const taken = (host: string, ...cookies: BrowserCookie[]) =>
    ownCookies(cookies, new MoodleSite(`https://${host}/moodle`)).map(
      ({ value }) => value,
    );
  assert.deepEqual(
    taken(
      "moodle.example.org",
      cookie("moodle.example.org"),
      cookie(".moodle.example.org"),
      cookie(".Example.org"),
      cookie("example.org"),
      cookie("cas.example.org"),
      cookie(".cas.example.org"),
      cookie("notmoodle.example.org"),
      cookie("moodle.example.org", "JSESSIONID"),
      cookie(".example.org", "AUTHSSO"),
    ),
    ["moodle.example.org", ".moodle.example.org", ".Example.org"],
  );
  assert.deepEqual(
    taken("notmoodle.example.org", cookie(".moodle.example.org")),
    [],
  );
});
