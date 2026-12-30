import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { Connections } from "../src/connections.ts";
import type { Item, Section } from "../src/course-model.ts";
import { Courses } from "../src/courses.ts";
import { Pace } from "../src/pace.ts";
import type { ProblemCode } from "../src/problem.ts";
import { Home } from "./agent.ts";
import type { FakeItem } from "./fake-moodle/data.ts";
import { type FakeMoodle, startFakeMoodle } from "./fake-moodle/server.ts";
import { connect } from "./fake-moodle/signed-in.ts";

const WAYS = ["session", "key"] as const;
const PROFILE = "/moodle/user/profile.php";
const REST = "/moodle/webservice/rest/server.php";

let moodle: FakeMoodle;
let homes: Home[];
/** Another site. Nothing must ever reach it. */
let elsewhere: Server;
let elsewhereUrl: string;
let reachedElsewhere: number;

beforeEach(async () => {
  moodle = await startFakeMoodle();
  homes = [];
  reachedElsewhere = 0;
  elsewhere = createServer((_req, res) => {
    reachedElsewhere += 1;
    res.end("elsewhere");
  }).listen(0, "127.0.0.1");
  await once(elsewhere, "listening");
  const { port } = elsewhere.address() as AddressInfo;
  elsewhereUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  // Whatever the test: nothing but reading, and only on this Moodle.
  const wrong = moodle.requests.filter(
    ({ method, refused, connector }) =>
      connector && (method !== "GET" || refused),
  );
  assert.deepEqual(wrong, []);
  assert.equal(reachedElsewhere, 0, "a request went to another site");
  elsewhere.close();
  await moodle.close();
  for (const home of homes) home.remove();
});

/** An agent of a computer that is only connected in these ways. */
async function agent(...ways: ("session" | "key")[]) {
  const home = new Home();
  homes.push(home);
  const connections = await connect(home, moodle, ...ways);
  return { connections, courses: coursesOf(home, connections) };
}

function coursesOf(home: Home, connections: Connections): Courses {
  return new Courses(connections, new Pace(join(home.folder, "pace.db"), 0));
}

function sent(): string[] {
  return moodle.requests
    .filter(({ connector }) => connector)
    .map(({ path }) => path);
}

const fails = (promise: Promise<unknown>, code: ProblemCode) =>
  assert.rejects(promise, { code });

function item(id: number): FakeItem {
  const found = moodle.courses
    .flatMap(({ sections }) => sections)
    .flatMap(({ items }) => items)
    .find((item) => item.id === id);
  assert.ok(found);
  return found;
}

const brief = ({ number, name, parent, items }: Section) => ({
  number,
  name,
  parent,
  items: items.map(({ id, type, name }) => `${id} ${type} ${name}`),
});

for (const way of WAYS) {
  test(`${way}: lists the courses, and tells an empty list from a failure`, async () => {
    const { courses } = await agent(way);
    const { answer, site } = await courses.list();
    assert.equal(site.url, moodle.url);
    assert.deepEqual(
      answer.map(({ id, name }) => [id, name]),
      [
        [2, "Astronomie imaginaire"],
        [3, "Réseaux & protocoles <fictifs>"],
      ],
    );
    const first = moodle.courses[0];
    assert.equal(
      answer[0]?.end,
      way === "key" ? first?.end?.getTime() : null,
      "only the key tells when a course ends",
    );

    moodle.courses.length = 0;
    const later = await agent(way);
    assert.deepEqual((await later.courses.list()).answer, []);

    const body = "<h1>New look</h1><a href='/moodle/login/logout.php'>Out</a>";
    moodle.addFault({ path: "/moodle/", status: 200, body });
    const other = await agent();
    void other;
    const last = coursesOf(homes[1] as Home, later.connections);
    await fails(last.list(), way === "key" ? "notMoodle" : "pageUnknown");
  });

  test(`${way}: shows the sections of a course and their items, in order`, async () => {
    const { courses } = await agent(way);
    const { answer } = await courses.content(2);
    assert.deepEqual(answer.map(brief), [
      {
        number: 0,
        name: "Généralités",
        parent: null,
        items: ["14 label Bienvenue", "11 resource Énoncé TP1"],
      },
      {
        number: 1,
        name: "Semaine 1 : planètes & comètes",
        parent: null,
        items: [
          "12 resource Plan du cours",
          "15 page Repères",
          "16 folder Documents de la semaine",
          "13 assign TP1 : carte du ciel",
          "17 quiz Test 1",
          "18 forum Questions",
        ],
      },
      {
        number: 2,
        name: "Semaine 2",
        parent: null,
        items: ["19 resource Corrigé du TP1"],
      },
    ]);
    const [general, , last] = answer;
    assert.equal(general?.summary, "Le ciel inventé, semaine après semaine.");
    assert.equal(general.items[0]?.text, "Apporter une carte du ciel.");
    assert.equal(last?.items[0]?.isOpen, false);
    assert.equal(last.items[0]?.restriction, "Not available until tomorrow");

    const inside = await courses.content(3);
    assert.deepEqual(inside.answer.map(brief), [
      {
        number: 0,
        name: "Général",
        parent: null,
        items: ["21 resource Adressage"],
      },
      { number: 1, name: "Chapitre 1", parent: null, items: [] },
      {
        number: 2,
        name: "Partie A",
        parent: 1,
        items: ["22 page Les ports"],
      },
    ]);
    assert.ok(!sent().some((path) => path.includes("/mod/")), "opens nothing");
  });

  test(`${way}: a course that is closed or unknown is not called empty`, async () => {
    const { courses } = await agent(way);
    const [first, second] = moodle.courses;
    assert.ok(first && second);
    first.access = "hidden";
    second.access = "not enrolled";
    for (const id of [2, 3, 999])
      await fails(courses.content(id), "notAllowed");
  });

  test(`${way}: reads each type of item`, async () => {
    const { courses } = await agent(way);
    const read = async (...args: Parameters<Courses["read"]>) =>
      (await courses.read(...args)).answer;

    const text = await read(2, 11);
    assert.deepEqual(text.document?.pages, [
      "Dessiner la carte d'une étoile inventée.\n",
    ]);
    const pdf = await read(2, 12);
    assert.equal(pdf.file?.name, "plan-du-cours.pdf");
    assert.deepEqual(pdf.document?.pages, [
      "Plan du cours : planètes inventées",
      "Séance 2 : comètes",
    ]);
    const page = await read(2, 15);
    assert.match(
      page.opened?.text ?? "",
      /^### À savoir\n\nUne année dure 400 jours\./,
    );
    const label = await read(2, 14);
    assert.equal(label.opened?.text, "Apporter une carte du ciel.");

    const folder = await read(2, 16);
    const names = folder.opened?.files.map(({ name }) => name);
    assert.deepEqual(names, ["Fiches/comètes.docx", "mesures.csv"]);
    assert.equal(folder.document, null, "no file is opened unless asked");
    const inside = await read(2, 16, "Fiches/comètes.docx");
    assert.deepEqual(inside.document?.pages, ["Une comète a une queue."]);
    assert.equal((await read(2, 16, "../autre.txt")).unread, "noSuchFile");

    const assignment = await read(2, 13);
    assert.match(
      assignment.opened?.text ?? "",
      /^Rendre un seul fichier, au format PDF\./,
    );
    assert.equal(assignment.opened?.dates.length, 2);
    assert.doesNotMatch(JSON.stringify(assignment), /PRIVATE/);
    const joined = await read(2, 13, "modèle.txt");
    assert.deepEqual(joined.document?.pages, ["Nom de l'étoile :\n"]);
  });

  test(`${way}: does not open what it must not`, async () => {
    const plain = { type: "resource", name: "Un document" };
    const [section] = moodle.courses[0]?.sections ?? [];
    section?.items.push(
      {
        ...plain,
        id: 31,
        files: [
          {
            name: "ailleurs.pdf",
            type: "",
            body: "",
            leadsTo: `${elsewhereUrl}/a.pdf`,
          },
        ],
      },
      {
        ...plain,
        id: 32,
        files: [{ name: "film.mp4", type: "video/mp4", body: "?" }],
      },
      {
        ...plain,
        id: 33,
        files: [
          {
            name: "piege.pdf",
            type: "",
            body: "",
            leadsTo: `${moodle.url}/mod/assign/view.php?id=13&action=submit&sesskey=x`,
          },
        ],
      },
      {
        ...plain,
        id: 34,
        files: [
          {
            name: "ferme.pdf",
            type: "",
            body: "",
            leadsTo: `${moodle.url}/login/index.php`,
          },
        ],
      },
    );
    const { courses } = await agent(way);
    const unread = async (id: number) =>
      (await courses.read(2, id)).answer.unread;
    await courses.content(2);
    const before = sent().length;
    for (const id of [17, 18]) assert.equal(await unread(id), "notRead");
    assert.equal(await unread(19), "restricted");
    await fails(courses.read(2, 999), "unknownItem");
    await fails(courses.read(2, 21), "unknownItem");
    assert.equal(sent().length, before, "refused without asking Moodle");

    assert.equal(await unread(31), "external");
    assert.equal(await unread(33), "redirected");
    assert.equal(await unread(34), "redirected");
    assert.ok(!moodle.requests.some(({ path }) => path.includes("assign")));
    assert.equal(await unread(32), "unsupported");
    assert.ok(!sent().some((path) => path.endsWith("film.mp4")));
  });

  test(`${way}: reads the files of a site that puts their path in the query`, async () => {
    moodle.filesInQuery = true;
    const { courses } = await agent(way);
    const { answer } = await courses.read(2, 16, "Fiches/comètes.docx");
    assert.deepEqual(answer.document?.pages, ["Une comète a une queue."]);
    assert.ok(sent().at(-1)?.endsWith("/pluginfile.php"));
  });

  test(`${way}: a question asked again does not read Moodle again`, async () => {
    const { courses } = await agent(way);
    const ask = () =>
      Promise.all([
        courses.list(),
        courses.list(),
        courses.content(2),
        courses.read(2, 11),
        courses.read(2, 11),
      ]);
    await ask();
    const { length } = sent();
    assert.equal(new Set(sent()).size, way === "key" ? 2 : 4);
    await ask();
    assert.equal(sent().length, length);
  });

  test(`${way}: an outage is not a refusal, and is not remembered`, async () => {
    const { courses, connections } = await agent(way);
    moodle.addFault({ path: "/moodle/", status: 503 });
    await fails(courses.list(), "httpStatus");
    moodle.clearFaults();
    moodle.addFault({ path: "/moodle/", drop: "midway", times: 1 });
    await fails(courses.list(), "network");
    assert.equal((await courses.list()).answer.length, 2);
    const { session, key } = await connections.vault.read();
    assert.equal((session ?? key)?.health.problem, null);
  });
}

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
