import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Agent, Home } from "./agent.ts";
import { startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";
import { leaked } from "./leaks.ts";

type Json = Record<string, unknown>;

/** What only one of the two ways can tell. */
const ONLY_ONE_WAY = ["note", "shortName", "period", "start", "end", "dates"];
const MARK = /\b[0-9a-f]{16}\b/g;

function inCommon(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inCommon);
  if (typeof value === "string") {
    // The page of an assignment lists its files with the instructions.
    return value.replace(MARK, "mark").replace("\n\n- modèle.txt", "");
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => !ONLY_ONE_WAY.includes(name))
      // Only the key counts the files of a folder before it is opened.
      .filter(([name, inside]) => name !== "files" || Array.isArray(inside))
      .map(([name, inside]) => [name, inCommon(inside)]),
  );
}

/** A question about a course, from the list of courses to the document. */
async function path(way: "session" | "key") {
  const moodle = await startFakeMoodle();
  const home = new Home();
  await connect(home, moodle, way);
  const agent = await Agent.start(home.env);
  const texts: string[] = [];
  const ask = async (name: string, args = {}) => {
    const { text, isError } = await agent.call(name, args);
    assert.equal(isError, false, text);
    texts.push(text);
    // The connector's own words come first, the document after.
    const end = text.indexOf("\n}") + 2;
    const header = JSON.parse(text.slice(0, end)) as Json;
    return { header, document: text.slice(end).trim() };
  };
  try {
    const answers = [
      await ask("my_courses"),
      await ask("course_content", { course: 2 }),
      await ask("course_content", { course: 2, section: 1 }),
      await ask("read_course_item", { course: 2, item: 13 }),
      await ask("read_course_item", { course: 2, item: 12 }),
      await ask("read_course_item", { course: 2, item: 16 }),
      await ask("read_course_item", {
        course: 2,
        item: 16,
        file: "Fiches/comètes.docx",
      }),
      await ask("read_course_item", { course: 2, item: 17 }),
    ];
    const count = moodle.requests.length;
    await ask("read_course_item", { course: 2, item: 12 });
    assert.equal(moodle.requests.length, count, "asked twice, read once");
    const refused = await agent.call("course_content", { course: 999 });
    assert.equal(refused.isError, true);
    texts.push(refused.text);

    for (const { method, refused } of moodle.requests) {
      assert.deepEqual([method, refused], ["GET", false]);
    }
    const all = texts.join("\n") + agent.stderr;
    assert.deepEqual(leaked([...moodle.secrets], all), []);
    assert.doesNotMatch(all, /PRIVATE|sesskey|token=|demo@example/);
    // Nothing of a course is written on this computer.
    for (const path of home.files()) {
      const words = ["Astronomie", "planètes", "Rendre un seul fichier"];
      assert.deepEqual(leaked(words, readFileSync(path)), [], path);
    }
    const site = moodle.url;
    return JSON.parse(JSON.stringify(answers).replaceAll(site, "SITE"));
  } finally {
    await agent.close();
    await moodle.close();
    home.remove();
  }
}

test("an agent finds a course, sees what it has and reads a document, the same by both ways", async () => {
  const [session, key] = await Promise.all([path("session"), path("key")]);
  assert.deepEqual(inCommon(session), inCommon(key));

  const [courses, , , assignment, pdf, folder, docx, quiz] = key;
  assert.deepEqual(
    courses.header.courses.map(({ id, period }: Json) => [id, period]),
    [
      [2, "current"],
      [3, "past"],
    ],
  );
  assert.match(session[0].header.note, /does not tell which courses are over/);
  assert.match(assignment.document, /Rendre un seul fichier/);
  for (const way of [session, key]) {
    assert.equal(way[3].header.dates.length, 2);
  }
  assert.equal(pdf.header.pages, 2);
  assert.match(
    pdf.document,
    /^\[(\w{16}) start\]\n\[\1 page 1\]\nPlan du cours.*\n\[\1 page 2\]\nSéance 2.*\n\[\1 end\]$/,
  );
  assert.deepEqual(folder.header.files, ["Fiches/comètes.docx", "mesures.csv"]);
  assert.equal(folder.document, "");
  assert.match(docx.document, /Une comète a une queue/);
  assert.match(quiz.header.message, /did not open it/);
  assert.equal(quiz.header.address, "SITE/mod/quiz/view.php?id=17");
});

test("a secret that a course repeats is not shown", async () => {
  const moodle = await startFakeMoodle();
  const home = new Home();
  const { vault } = await connect(home, moodle, "session", "key");
  const { session, key } = await vault.read();
  const secrets = [session?.cookies[0]?.value ?? "", key?.token ?? ""];
  const [course] = moodle.courses;
  assert.ok(course && secrets.every(({ length }) => length >= 16));
  course.fullName = `Astronomie ${secrets.join(" ")}`;
  // Around the limit of a summary, and all along a page of several parts.
  const [first, second] = course.sections;
  const page = second?.items.find(({ id }) => id === 15);
  assert.ok(first && page);
  const [cookie = "", token = ""] = secrets;
  first.summary = `<p>${"x".repeat(484)}${token} suite</p>`;
  page.html = `<p>${`${"y".repeat(971)}${cookie}`.repeat(60)}</p>`;
  const agent = await Agent.start(home.env);
  try {
    const { text } = await agent.call("my_courses");
    assert.match(text, /"Astronomie … …"/);
    assert.deepEqual(leaked(secrets, text), []);
    const half = [cookie, token].flatMap((secret) => [
      secret.slice(0, 8),
      secret.slice(-8),
    ]);
    const content = await agent.call("course_content", { course: 2 });
    assert.match(content.text, /x…/);
    assert.deepEqual(leaked(half, content.text), []);
    for (const part of [1, 2, 3]) {
      const read = await agent.call("read_course_item", {
        course: 2,
        item: 15,
        part,
      });
      assert.match(read.text, /y…y/);
      assert.deepEqual(leaked(half, read.text), [], `part ${part}`);
    }
  } finally {
    await agent.close();
    await moodle.close();
    home.remove();
  }
});

test("a session that ends does not stop the calendar", async () => {
  const moodle = await startFakeMoodle();
  const home = new Home();
  await connect(home, moodle, "session");
  const agent = await Agent.start({
    ...home.env,
    MOODLE_AGENT_CALENDAR_URL: moodle.calendarUrl,
  });
  try {
    await agent.call("course_content", { course: 2 });
    moodle.expireSessions();
    const { text, isError } = await agent.call("read_course_item", {
      course: 2,
      item: 11,
    });
    assert.equal(isError, true);
    assert.match(text, /session has expired.* signin$/);
    const dates = await agent.call("upcoming_deadlines");
    assert.equal(dates.isError, false);
    assert.match(dates.text, /TP1/);
  } finally {
    await agent.close();
    await moodle.close();
    home.remove();
  }
});
