import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item } from "../src/course-model.ts";
import { readCourse } from "../src/course-page.ts";
import { parseHtml } from "../src/html.ts";
import { MoodleSite } from "../src/site.ts";
import type { Home } from "./agent.ts";
import {
  agent,
  coursesOf,
  fails,
  homes,
  item,
  moodle,
  sent,
  WAYS,
} from "./courses.ts";

const PROFILE = "/moodle/user/profile.php";
const REST = "/moodle/webservice/rest/server.php";

test("both ways describe a course in the same way", async () => {
  const answers = [];
  item(12).name = "Plan & <cours>";
  for (const way of WAYS) {
    const { courses } = await agent(way);
    const sections = [
      ...(await courses.content(2)).answer,
      ...(await courses.content(3)).answer,
    ];
    // The key tells more before an item is opened: its dates and its files.
    const same = (item: Item) => ({ ...item, dates: null, files: null });
    answers.push(
      sections.map((section) => ({
        ...section,
        items: section.items.map(same),
      })),
    );
  }
  assert.deepEqual(answers[0], answers[1]);
  assert.equal(answers[1]?.[1]?.items[0]?.name, "Plan & <cours>");
});

test("a course shown section by section is read one section at a time", async () => {
  const [course] = moodle.courses;
  assert.ok(course);
  course.shows = "one section";
  const { courses } = await agent("session");
  const { answer } = await courses.content(2);
  assert.deepEqual(
    answer.map(({ isLoaded, items }) => [isLoaded, items.length]),
    [
      [true, 2],
      [false, 0],
      [false, 0],
    ],
  );
  await fails(courses.read(2, 12), "unknownItem");
  const one = await courses.content(2, 1);
  assert.equal(one.answer.length, 3);
  assert.equal(one.answer[1]?.items.length, 6);
  assert.equal((await courses.read(2, 12)).answer.document?.total, 2);
  await fails(courses.content(2, 9), "unknownSection");
});

test("a course made of one item leads to it", async () => {
  const [course] = moodle.courses;
  assert.ok(course);
  course.shows = "one item";
  course.sections = [{ number: 0, name: "", items: [item(15)] }];
  const { courses } = await agent("session");
  const { answer } = await courses.content(2);
  assert.deepEqual(
    answer.flatMap(({ items }) => items).map(({ id, type }) => [id, type]),
    [[15, "page"]],
  );
  const page = await courses.read(2, 15);
  assert.match(page.answer.opened?.text ?? "", /400 jours/);
});

test("a folder shown on the page of its course is open, even when no name of a file can be shown", () => {
  const site = new MoodleSite("https://moodle.example.org");
  const area = `${site.url}/pluginfile.php/7/mod_folder/content/0`;
  const folder = (...names: string[]) => {
    const links = names.map((name) => `<a href="${area}/${name}">?</a>`);
    const page = `<ul data-for="course_sectionlist"><li id="section-0">
<ul><li id="module-7" class="modtype_folder">${links.join("")}</li></ul></li></ul>`;
    const item = readCourse(parseHtml(page), site)?.[0]?.items[0];
    assert.ok(item);
    const files = item.files?.map(({ name }) => name) ?? null;
    return [item.isOpen, files, item.hasRefusedFile];
  };
  assert.deepEqual(folder(), [false, null, false]);
  assert.deepEqual(folder("a.txt"), [true, ["a.txt"], false]);
  assert.deepEqual(folder("a%252F.txt"), [true, [], true]);
  assert.deepEqual(folder("a%252F.txt", "b.txt"), [true, ["b.txt"], true]);
});

test("the key comes first, and the session when the key is not enough", async () => {
  const both = await agent("session", "key");
  await both.courses.list();
  assert.deepEqual(new Set(sent()), new Set([REST]));

  const { functions } = moodle.service;
  moodle.service.functions = ["core_webservice_get_site_info"];
  moodle.requests.length = 0;
  const second = await agent("session", "key");
  assert.equal((await second.courses.list()).answer.length, 2);
  assert.deepEqual(sent(), [REST, PROFILE]);
  await fails((await agent("key")).courses.list(), "keyNotEnough");

  moodle.service.functions = functions;
  moodle.service.givesFiles = false;
  const third = await agent("session", "key");
  const { answer } = await third.courses.read(2, 11);
  assert.equal(answer.document?.pages.length, 1);
  await fails((await agent("key")).courses.read(2, 11), "keyNotEnough");
});

test("a key that Moodle refuses is not tried again", async () => {
  const { courses, connections } = await agent("session", "key");
  const alone = await agent("key");
  moodle.key = "another";
  assert.equal((await courses.list()).answer.length, 2);
  const { key } = await connections.vault.read();
  assert.equal(key?.health.problem?.code, "keyRefused");
  moodle.requests.length = 0;
  await courses.content(2);
  assert.ok(!sent().includes(REST));
  await fails(alone.courses.list(), "keyRefused");
  moodle.requests.length = 0;
  await fails(alone.courses.list(), "keyRefused");
  assert.deepEqual(sent(), []);
});

test("without a session or a key, asks for one", async () => {
  await fails((await agent()).courses.list(), "coursesNotSet");
});

test("a session that ends in the middle is told so, and not tried again", async () => {
  const { courses, connections } = await agent("session");
  await courses.content(2);
  moodle.expireSessions();
  await fails(courses.read(2, 11), "signInAgain");
  const { session } = await connections.vault.read();
  assert.equal(session?.health.problem?.code, "sessionExpired");
  moodle.requests.length = 0;
  await fails(courses.read(2, 12), "signInAgain");
  assert.deepEqual(sent(), []);
});

test("a page that sends to sign in does not end a session that works", async () => {
  const { courses, connections } = await agent("session");
  await courses.content(2);
  const headers = { location: `${moodle.url}/login/index.php` };
  moodle.addFault({ path: "/moodle/mod/", status: 303, headers });
  await fails(courses.read(2, 15), "notAllowed");
  const { session } = await connections.vault.read();
  assert.equal(session?.health.problem, null);
  moodle.clearFaults();
  assert.ok((await courses.read(2, 15)).answer.opened);
});

test("the session that Moodle renews with each page is kept", async () => {
  moodle.renewSessions = true;
  const { courses, connections } = await agent("session");
  await courses.list();
  await courses.read(2, 12);
  await courses.read(2, 16, "mesures.csv");
  assert.ok(sent().length > 5);
  const other = coursesOf(homes[0] as Home, connections);
  assert.equal((await other.list()).answer.length, 2);
});

test("answers known before signing out are not given after", async () => {
  const { courses, connections } = await agent("session");
  await courses.list();
  await connections.vault.update((secrets) => {
    delete secrets.session;
  });
  await fails(courses.list(), "coursesNotSet");
});
