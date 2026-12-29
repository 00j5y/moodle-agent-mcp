import assert from "node:assert/strict";
import { request } from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { Browser } from "./fake-moodle/browser.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";

let moodle: FakeMoodle;
beforeEach(async () => {
  moodle = await startFakeMoodle();
});
afterEach(() => moodle.close());

const unfold = (calendar: string) => calendar.replace(/\r\n[\t ]/g, "");

test("listens on this machine only", () => {
  assert.equal(new URL(moodle.url).hostname, "127.0.0.1");
});

test("signing in opens the courses and their files", async () => {
  const browser = new Browser();
  const home = await browser.signIn(moodle);
  assert.equal(home.url, `${moodle.url}/my/`);
  assert.match(await home.text(), /Réseaux &amp; protocoles &lt;fictifs&gt;/);

  const course = await browser.open(`${moodle.url}/course/view.php?id=2`);
  assert.match(await course.text(), /mod\/resource\/view\.php\?id=11/);

  for (const { id, type, body } of moodle.courses.flatMap((c) => c.files)) {
    const file = await browser.open(
      `${moodle.url}/mod/resource/view.php?id=${id}`,
    );
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), type);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), body);
  }
  assert.ok(moodle.requests.every(({ refused }) => !refused));
});

test("a wrong password, a reused ticket or a visitor cookie opens nothing", async () => {
  const browser = new Browser();
  const denied = await browser.signIn(moodle, {
    username: "demo",
    password: "wrong",
  });
  assert.equal(denied.status, 401);
  assert.ok(browser.cookies.has("MoodleSession"));
  const page = await browser.open(`${moodle.url}/my/`);
  assert.match(page.url, /\/cas\/login/);

  const forged = await fetch(`${moodle.url}/login/index.php?ticket=ST-forged`);
  assert.equal(forged.status, 401);
});

test("sessions expire on demand", async () => {
  const browser = new Browser();
  await browser.signIn(moodle);

  moodle.expireSessions();
  const raw = await fetch(`${moodle.url}/my/`, {
    headers: {
      cookie: `MoodleSession=${browser.cookies.get("MoodleSession")}`,
    },
    redirect: "manual",
  });
  assert.equal(raw.status, 303);
  assert.match(raw.headers.get("location") ?? "", /\/login\/index\.php$/);
  const renewed = await browser.open(`${moodle.url}/my/`);
  assert.equal(renewed.url, `${moodle.url}/my/`, "single sign-on still valid");

  moodle.expireSignOn();
  const signIn = await browser.open(`${moodle.url}/my/`);
  assert.match(signIn.url, /\/cas\/login/);
});

test("exports the calendar without a session", async () => {
  const response = await fetch(moodle.calendarUrl);
  assert.match(response.headers.get("content-type") ?? "", /^text\/calendar/);
  const calendar = await response.text();
  assert.match(calendar, /\r\n\t\r\n/, "keeps Moodle's odd folding");
  const lines = unfold(calendar).split("\r\n");
  assert.equal(lines.filter((line) => line === "BEGIN:VEVENT").length, 3);
  assert.ok(lines.includes("DTSTART:20270326T225900Z"));
  assert.ok(lines.includes("DTEND:20270402T093000Z"));
  assert.ok(lines.includes("CATEGORIES:RES&PROTO"));
  assert.ok(
    lines.includes(
      "DESCRIPTION:Rendre un seul fichier\\, au format PDF \\; nom libre.\\nMerci.",
    ),
  );

  moodle.events.length = 1;
  const shorter = await (await fetch(moodle.calendarUrl)).text();
  assert.equal(shorter.match(/BEGIN:VEVENT/g)?.length, 1);
});

test("a wrong calendar key answers 200 with an error, like Moodle", async () => {
  const url = new URL(moodle.calendarUrl);
  url.searchParams.set("authtoken", "wrong");
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "Invalid authentication");
});

test("breaks on demand, then recovers", async () => {
  const path = "/moodle/calendar/";
  moodle.addFault({ path, status: 503, times: 1 });
  assert.equal((await fetch(moodle.calendarUrl)).status, 503);

  moodle.addFault({ path, drop: "before", times: 1 });
  await assert.rejects(fetch(moodle.calendarUrl));

  moodle.addFault({ path, drop: "midway", times: 1 });
  const cut = await fetch(moodle.calendarUrl);
  assert.equal(cut.status, 200);
  await assert.rejects(cut.text());

  moodle.addFault({ path, delayMs: 60_000 });
  await assert.rejects(
    fetch(moodle.calendarUrl, { signal: AbortSignal.timeout(100) }),
    { name: "TimeoutError" },
  );
  moodle.clearFaults();
  assert.equal((await fetch(moodle.calendarUrl)).status, 200);
});

/** Unlike fetch, sends the request target exactly as written. */
function send(method: string, path: string, cookie: string): Promise<number> {
  const { hostname, port } = new URL(moodle.url);
  return new Promise((resolve, reject) => {
    request({ hostname, port, method, path, headers: { cookie } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });
}

test("refuses and logs every request outside the allowlist", async () => {
  const browser = new Browser();
  await browser.signIn(moodle);
  const cookie = `MoodleSession=${browser.cookies.get("MoodleSession")}`;
  assert.equal(await send("GET", "/moodle/my/", cookie), 200);
  moodle.requests.length = 0;

  const forbidden = [
    // Writing: submit, answer, message, enrol, call a web service.
    ["POST", "/moodle/mod/assign/view.php"],
    ["POST", "/moodle/mod/quiz/processattempt.php"],
    ["POST", "/moodle/lib/ajax/service.php"],
    ["POST", "/moodle/enrol/index.php"],
    ["POST", "/moodle/webservice/rest/server.php"],
    // Allowed pages, with a method that writes.
    ["POST", "/moodle/course/view.php?id=2"],
    ["PUT", "/moodle/my/"],
    ["DELETE", "/moodle/my/"],
    // Moodle also changes things on plain GET requests.
    ["GET", "/moodle/login/logout.php"],
    ["GET", "/moodle/course/view.php?id=2&edit=on"],
    ["GET", "/moodle/mod/assign/view.php?id=5&action=editsubmission"],
    // Attempts to slip through.
    ["GET", "/moodle/course/view.php?id=2&id=3"],
    ["GET", "/moodle/my/../login/logout.php"],
    ["GET", "/moodle/my/%2e%2e/login/logout.php"],
    ["GET", "//example.org/moodle/my/"],
    ["GET", "http://example.org/moodle/my/"],
  ] as const;
  for (const [method, path] of forbidden) {
    assert.equal(await send(method, path, cookie), 403, `${method} ${path}`);
  }
  assert.equal(moodle.requests.length, forbidden.length);
  assert.ok(moodle.requests.every(({ refused }) => refused));
  assert.deepEqual(
    moodle.requests.map(({ method }) => method),
    forbidden.map(([method]) => method),
  );
});

test("the request log never holds a secret", async () => {
  const browser = new Browser();
  await browser.signIn(moodle);
  await fetch(moodle.calendarUrl);
  const log = JSON.stringify(moodle.requests);
  const token = new URL(moodle.calendarUrl).searchParams.get("authtoken");
  assert.ok(token && log.includes("authtoken") && log.includes("ticket"));
  for (const secret of [token, "ST-", ...browser.cookies.values()]) {
    assert.ok(!log.includes(secret));
  }
});
