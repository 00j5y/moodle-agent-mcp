import assert from "node:assert/strict";
import { request } from "node:http";
import { connect } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import { Browser } from "./fake-moodle/browser.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";

let moodle: FakeMoodle;
beforeEach(async () => {
  moodle = await startFakeMoodle({
    now: () => new Date("2027-03-20T12:00:00Z"),
  });
});
afterEach(() => moodle.close());

const unfold = (calendar: string) => calendar.replace(/\r\n[\t ]/g, "");

// The address in `url` is the one the server really listens on.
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

  const items = moodle.courses
    .flatMap(({ sections }) => sections)
    .flatMap(({ items }) => items)
    .filter((item) => item.type === "resource" && !item.restriction);
  assert.equal(items.length, 3);
  for (const { id, files = [] } of items) {
    const file = await browser.open(
      `${moodle.url}/mod/resource/view.php?id=${id}`,
    );
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), files[0]?.type);
    const body = Buffer.from(await file.arrayBuffer());
    assert.deepEqual(body, Buffer.from(files[0]?.body ?? ""));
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

  const casLogin = `${new URL(moodle.url).origin}/cas/login?service=${encodeURIComponent(`${moodle.url}/login/index.php`)}`;
  const granted = await fetch(casLogin, {
    headers: { cookie: `TGC=${browser.cookies.get("TGC")}` },
    redirect: "manual",
  });
  const ticket = granted.headers.get("location") ?? "";
  assert.match(ticket, /ticket=ST-/);

  moodle.expireSignOn();
  assert.equal((await fetch(ticket)).status, 401, "unused tickets die too");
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
  assert.ok(lines.includes("CATEGORIES:RES&amp\\;PROTO"));
  assert.ok(
    lines.includes(
      "DESCRIPTION:Rendre un seul fichier\\, au format PDF \\; nom libre.\\nMerci.",
    ),
  );

  moodle.events.length = 1;
  const shorter = await (await fetch(moodle.calendarUrl)).text();
  assert.equal(shorter.match(/BEGIN:VEVENT/g)?.length, 1);
});

test("exports only the last 5 and the next 60 days", async () => {
  const count = async () =>
    (await (await fetch(moodle.calendarUrl)).text()).match(/BEGIN:VEVENT/g)
      ?.length ?? 0;
  moodle.now = () => new Date("2027-04-01T00:00:00Z");
  assert.equal(await count(), 2, "the first event is over for 5 days");
  moodle.now = () => new Date("2027-01-26T12:00:00Z");
  assert.equal(await count(), 1, "only the first event is within 60 days");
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
    ["GET", "/moodle/enrol/index.php?id=2"],
    // What is private, or changes when it is opened.
    ["GET", "/moodle/mod/quiz/view.php?id=17"],
    ["GET", "/moodle/mod/forum/view.php?id=18"],
    ["GET", "/moodle/user/view.php?id=9"],
    ["GET", "/moodle/user/profile.php?id=9"],
    [
      "GET",
      "/moodle/pluginfile.php/13/assignsubmission_file/submission_files/7/a.pdf",
    ],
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

/** Sends bytes as they are, for requests no HTTP client would write. */
function sendRaw(payload: string): Promise<string> {
  const { hostname, port } = new URL(moodle.url);
  return new Promise((resolve, reject) => {
    let answer = "";
    connect(Number(port), hostname)
      .on("data", (chunk) => {
        answer += chunk;
      })
      .on("error", reject)
      .on("close", () => resolve(answer))
      .end(payload);
  });
}

test("logs refused requests as received, even the ones Node rejects", async () => {
  const browser = new Browser();
  await browser.signIn(moodle);
  const cookie = `Cookie: MoodleSession=${browser.cookies.get("MoodleSession")}\r\n`;
  const cases = [
    // The path is judged and logged before any clean-up.
    ["GET", "/\\example.org/moodle/my/", ""],
    ["GET", "/moodle/login/logout.php/../../my/", ""],
    // Requests that Node answers by itself.
    ["POST", "/moodle/mod/assign/view.php", "Expect: anything\r\n"],
    ["FOO", "/moodle/my/", ""],
    // A read that carries, or hides, a write.
    ["GET", "/moodle/my/", "Content-Length: 12\r\n\r\naction=write"],
    ["GET", "/moodle/my/", "Transfer-Encoding: chunked\r\n\r\n0\r\n"],
    ["GET", "/moodle/my/", "X-HTTP-Method-Override: DELETE\r\n"],
  ] as const;
  for (const [method, path, rest] of cases) {
    moodle.requests.length = 0;
    const answer = await sendRaw(
      `${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${cookie}${rest}\r\n`,
    );
    assert.match(answer, /^HTTP\/1\.1 4\d\d /, `${method} ${path} ${rest}`);
    const [entry, ...others] = moodle.requests;
    assert.equal(others.length, 0);
    assert.deepEqual(
      { method: entry?.method, path: entry?.path, refused: entry?.refused },
      { method, path, refused: true },
    );
  }

  moodle.requests.length = 0;
  await sendRaw("GET /moodle/my/ HTTP/1.1\r\nConnection: close\r\n\r\n");
  assert.equal(moodle.requests[0]?.refused, true, "a request without a Host");

  moodle.requests.length = 0;
  await sendRaw(
    `GET /moodle/my/ HTTP/1.1\r\nHost: x\r\n${cookie}\r\nFOO /moodle/other HTTP/1.1\r\n\r\n`,
  );
  assert.deepEqual(
    moodle.requests.map(({ path, refused }) => [path, refused]),
    [
      ["/moodle/my/", false],
      ["/moodle/other", true],
    ],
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
